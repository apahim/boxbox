import base64
import hashlib
import json
import logging
import time

from flask import Flask, jsonify, redirect, render_template, request, url_for
from flask_sqlalchemy import SQLAlchemy
from werkzeug.middleware.proxy_fix import ProxyFix
from flask_migrate import Migrate
from flask_login import LoginManager, current_user
from flask_wtf.csrf import CSRFProtect
from flask_limiter import Limiter
from flask_limiter.util import get_remote_address
from authlib.integrations.flask_client import OAuth

db = SQLAlchemy()
migrate = Migrate()
login_manager = LoginManager()
csrf = CSRFProtect()
oauth = OAuth()
limiter = Limiter(key_func=get_remote_address, default_limits=["60/minute"],
                  storage_uri="memory://")


def _configure_logging(app):
    if not app.debug and not app.testing:
        handler = logging.StreamHandler()
        handler.setLevel(logging.INFO)
        handler.setFormatter(logging.Formatter(
            '%(asctime)s %(levelname)s %(name)s: %(message)s'
        ))
        app.logger.addHandler(handler)
        app.logger.setLevel(logging.INFO)


def _mapkit_token_exp(token):
    """Return the exp claim (unix seconds) of a JWT, or None if unparseable.

    Does not verify the signature — used only to check token expiry.
    """
    parts = token.split('.')
    if len(parts) != 3:
        return None
    payload = parts[1]
    payload += '=' * (-len(payload) % 4)
    try:
        claims = json.loads(base64.urlsafe_b64decode(payload))
    except (ValueError, TypeError):
        return None
    exp = claims.get('exp')
    return float(exp) if isinstance(exp, (int, float)) else None


def _validate_env(app):
    """Ensure critical env vars are set for production."""
    if app.config.get('TESTING') or app.debug:
        return

    if not app.config.get('MAPKIT_TOKEN'):
        raise RuntimeError('MAPKIT_TOKEN environment variable is required')

    exp = _mapkit_token_exp(app.config['MAPKIT_TOKEN'])
    if exp is not None:
        days_left = (exp - time.time()) / 86400
        if days_left <= 0:
            app.logger.error(
                'MAPKIT_TOKEN has expired — track maps will not load. '
                'Regenerate with scripts/generate_mapkit_token.py, '
                'update .env.production on the droplet, and restart web'
            )
        elif days_left < 30:
            app.logger.warning('MAPKIT_TOKEN expires in %d days', int(days_left))

    if app.config.get('SECRET_KEY') == 'dev-secret-change-me':
        raise RuntimeError('SECRET_KEY must be changed for production')

    if app.config.get('SQLALCHEMY_DATABASE_URI', '').startswith('sqlite:'):
        raise RuntimeError('DATABASE_URL must be set to a PostgreSQL URI for production')

    if not app.config.get('GOOGLE_CLIENT_ID') or not app.config.get('GOOGLE_CLIENT_SECRET'):
        raise RuntimeError('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are required')


def _register_error_handlers(app):
    def wants_json():
        return request.headers.get('X-Requested-With') == 'fetch'

    @app.errorhandler(403)
    def forbidden(e):
        if wants_json():
            return jsonify(error='Forbidden'), 403
        return render_template('errors/403.html'), 403

    @app.errorhandler(404)
    def not_found(e):
        if wants_json():
            return jsonify(error='Not found'), 404
        return render_template('errors/404.html'), 404

    @app.errorhandler(429)
    def rate_limited(e):
        if wants_json():
            return jsonify(error='Too many requests'), 429
        return render_template('errors/429.html'), 429

    @app.errorhandler(500)
    def internal_error(e):
        app.logger.exception('Unhandled exception')
        if wants_json():
            return jsonify(error='Internal server error'), 500
        return render_template('errors/500.html'), 500


def _add_security_headers(app):
    @app.after_request
    def set_security_headers(response):
        response.headers['X-Content-Type-Options'] = 'nosniff'
        response.headers['X-Frame-Options'] = 'DENY'

        if not app.debug:
            response.headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains'

        csp = (
            "default-src 'self'; "
            "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net https://cdn.plot.ly https://cdn.apple-mapkit.com; "
            "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com; "
            "font-src 'self' https://cdn.jsdelivr.net https://fonts.gstatic.com; "
            "img-src 'self' data: https://*.apple-mapkit.com https://*.googleapis.com; "
            "connect-src 'self' https://*.apple-mapkit.com https://cdn.apple-mapkit.com https://cdn.jsdelivr.net; "
            "worker-src blob:; "
            "media-src 'self' blob:; "
        )
        response.headers['Content-Security-Policy'] = csp

        return response


def create_app(config_name=None):
    app = Flask(__name__)

    if config_name == 'testing':
        from app.config import TestingConfig
        app.config.from_object(TestingConfig)
    else:
        from app.config import Config
        app.config.from_object(Config)
        # Trust X-Forwarded-* headers from Caddy reverse proxy
        app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)

    _configure_logging(app)
    _validate_env(app)

    db.init_app(app)
    migrate.init_app(app, db)
    login_manager.init_app(app)
    csrf.init_app(app)
    limiter.init_app(app)
    login_manager.login_view = 'index'

    oauth.init_app(app)
    oauth.register(
        name='google',
        server_metadata_url='https://accounts.google.com/.well-known/openid-configuration',
        client_kwargs={'scope': 'openid email profile'},
    )

    from app.models import User

    @login_manager.user_loader
    def load_user(user_id):
        return db.session.get(User, int(user_id))

    # Blueprints
    from app.auth import bp as auth_bp
    app.register_blueprint(auth_bp, url_prefix='/auth')

    from app.tracks import bp as tracks_bp
    app.register_blueprint(tracks_bp, url_prefix='/tracks')

    from app.sessions import bp as sessions_bp
    app.register_blueprint(sessions_bp, url_prefix='/sessions')

    from app.api import bp as api_bp
    app.register_blueprint(api_bp, url_prefix='/api')

    from app.dashboard import bp as dashboard_bp
    app.register_blueprint(dashboard_bp, url_prefix='/dashboard')

    from app.legal import bp as legal_bp
    app.register_blueprint(legal_bp)

    from app.admin import bp as admin_bp
    app.register_blueprint(admin_bp, url_prefix='/admin')

    # CLI commands
    from app.cli import (seed_tracks, import_session, reingest_session,
                         seed_demo, set_admin,
                         compute_track_dna)
    app.cli.add_command(seed_tracks)
    app.cli.add_command(import_session)
    app.cli.add_command(reingest_session)
    app.cli.add_command(seed_demo)
    app.cli.add_command(set_admin)
    app.cli.add_command(compute_track_dna)

    _register_error_handlers(app)
    _add_security_headers(app)

    @app.before_request
    def check_terms_accepted():
        if not current_user.is_authenticated:
            return
        if current_user.terms_accepted_at:
            return
        allowed = {
            'index', 'auth.logout', 'auth.callback', 'auth.login_google',
            'legal.terms', 'legal.privacy', 'legal.accept_terms', 'static',
            'dashboard.shared_view', 'health',
        }
        if request.endpoint in allowed:
            return
        return redirect(url_for('legal.accept_terms'))

    # Cache-busting version for static assets
    app.config['ASSET_VERSION'] = hashlib.md5(str(time.time()).encode()).hexdigest()[:8]

    @app.context_processor
    def inject_asset_version():
        return {'asset_v': app.config['ASSET_VERSION']}

    @app.route('/health')
    @limiter.exempt
    def health():
        return jsonify(status='ok')

    @app.route('/')
    def index():
        if current_user.is_authenticated:
            return redirect(url_for('sessions.list_sessions'))

        # Featured tracks for the landing page: official tracks with a
        # computed Track DNA card (the circuit-guide content worth
        # showing off), capped at a grid of six.
        from app.models import Track, TrackDnaCard
        from app.track_dna.badges import badge_svg

        featured_tracks = []
        for track in (Track.query.filter_by(created_by=None)
                      .order_by(Track.name).all()):
            card = (TrackDnaCard.query.filter_by(track_id=track.id)
                    .order_by(TrackDnaCard.methodology_version.desc()).first())
            if card is None:
                continue
            trajectory = (card.support_json or {}).get('trajectory') or {}
            featured_tracks.append({
                'track': track,
                'badge': badge_svg(trajectory),
                'corner_count': len(
                    ((card.support_json or {}).get('consensus') or {})
                    .get('corners') or []),
                'length_m': trajectory.get('length_m'),
            })
            if len(featured_tracks) >= 6:
                break

        return render_template('landing.html',
                               featured_tracks=featured_tracks)

    return app
