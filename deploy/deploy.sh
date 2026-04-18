#!/bin/bash
# ═══════════════════════════════════════════════════════════════
#  Trasealla Delivery — Full Production Deploy Script
#  Server: 72.61.177.109 (srv1067076)
#  Domain: delivery.trasealla.com
#
#  FIRST TIME:  bash deploy.sh --init
#  UPDATES:     bash deploy.sh
#
#  Repos:
#    Backend:  https://github.com/osamahkenawy/deliver-service-backend.git
#    Frontend: https://github.com/osamahkenawy/delivery-service-frontend.git
# ═══════════════════════════════════════════════════════════════
set -euo pipefail

# ─── Config ───────────────────────────────────────────────────
DOMAIN="delivery.trasealla.com"
SERVER_IP="72.61.177.109"
DEPLOY_DIR="/var/www/delivery"
BACKEND_DIR="$DEPLOY_DIR/backend"
FRONTEND_DIR="$DEPLOY_DIR/frontend"
LOG_DIR="$DEPLOY_DIR/logs"
BACKEND_REPO="https://github.com/osamahkenawy/deliver-service-backend.git"
FRONTEND_REPO="https://github.com/osamahkenawy/delivery-service-frontend.git"
DB_NAME="trasealla_delivery"
DB_USER="trasealla_delivery_user"
BACKEND_PORT=4001

# ─── Auto-detect local Mac → SSH to server ────────────────────
SERVER="root@$SERVER_IP"
REMOTE_DEPLOY="$DEPLOY_DIR/deploy"

if [[ "$(uname)" == "Darwin" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
  echo -e "\n\033[1;33m⚠️  Running on Mac — syncing scripts & deploying via SSH...\033[0m\n"

  # Sync deploy scripts to server
  echo -e "\033[0;34m▶\033[0m Syncing deploy scripts to server..."
  rsync -avz --delete --exclude '.DS_Store' "$SCRIPT_DIR/" "$SERVER:$REMOTE_DEPLOY/"
  echo -e "\033[0;32m  ✅ Deploy scripts synced\033[0m"

  # Sync local backend source to server
  echo -e "\033[0;34m▶\033[0m Syncing backend source to server..."
  rsync -avz --delete --exclude '.DS_Store' --exclude 'node_modules' --exclude '.env' \
    --exclude 'uploads' --exclude '.git' \
    "$SCRIPT_DIR/../" "$SERVER:$BACKEND_DIR/"
  echo -e "\033[0;32m  ✅ Backend source synced\033[0m"

  # Run this same script on the server with same args
  ssh -t -o ConnectTimeout=10 "$SERVER" "bash $REMOTE_DEPLOY/deploy.sh ${1:-}"
  exit $?
fi

# ─── Colors ───────────────────────────────────────────────────
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

log()   { echo -e "${BLUE}▶${NC} $1"; }
ok()    { echo -e "${GREEN}  ✅ $1${NC}"; }
warn()  { echo -e "${YELLOW}  ⚠️  $1${NC}"; }
fail()  { echo -e "${RED}  ❌ $1${NC}"; }

# ═══════════════════════════════════════════════════════════════
#  FIRST-TIME INITIALIZATION (--init flag)
# ═══════════════════════════════════════════════════════════════
init_server() {
  echo ""
  echo "═══════════════════════════════════════════════════════"
  echo "  Trasealla Delivery — FIRST-TIME SERVER SETUP"
  echo "  Server: $SERVER_IP | Domain: $DOMAIN"
  echo "═══════════════════════════════════════════════════════"
  echo ""

  # ── 1. Directories ──────────────────────────────────────────
  log "Step 1: Creating directories..."
  mkdir -p "$DEPLOY_DIR"/logs
  mkdir -p "$DEPLOY_DIR"/nginx
  ok "Directories created"

  # ── 2. Clone repos ─────────────────────────────────────────
  log "Step 2: Cloning repositories..."
  git config --global --add safe.directory "$BACKEND_DIR" 2>/dev/null || true
  git config --global --add safe.directory "$FRONTEND_DIR" 2>/dev/null || true

  if [ -d "$BACKEND_DIR/.git" ]; then
    warn "Backend repo exists, pulling latest..."
    cd "$BACKEND_DIR" && git pull origin main
  else
    git clone "$BACKEND_REPO" "$BACKEND_DIR"
  fi
  ok "Backend repo ready"

  if [ -d "$FRONTEND_DIR/.git" ]; then
    warn "Frontend repo exists, pulling latest..."
    cd "$FRONTEND_DIR" && git pull origin main
  else
    git clone "$FRONTEND_REPO" "$FRONTEND_DIR"
  fi
  ok "Frontend repo ready"

  # ── 3. MySQL database & user ────────────────────────────────
  log "Step 3: Setting up MySQL database..."

  # Detect how to connect as MySQL root (auth_socket on Ubuntu 24.04)
  if sudo mysql -e "SELECT 1" &>/dev/null; then
    MYSQL_ROOT="sudo mysql"
  elif mysql -u root -e "SELECT 1" &>/dev/null; then
    MYSQL_ROOT="mysql -u root"
  else
    echo -e "  ${YELLOW}Enter MySQL root password:${NC}"
    read -s -p "  Root password: " MYSQL_ROOT_PASS
    echo ""
    MYSQL_ROOT="mysql -u root -p$MYSQL_ROOT_PASS"
  fi

  if $MYSQL_ROOT -e "USE $DB_NAME" 2>/dev/null; then
    warn "Database '$DB_NAME' already exists"
  else
    $MYSQL_ROOT <<EOSQL
CREATE DATABASE IF NOT EXISTS $DB_NAME
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
EOSQL
    ok "Database '$DB_NAME' created"
  fi

  echo ""
  echo -e "  ${YELLOW}Enter a password for MySQL user '$DB_USER':${NC}"
  read -s -p "  Password: " DB_PASS
  echo ""

  $MYSQL_ROOT <<EOSQL
CREATE USER IF NOT EXISTS '$DB_USER'@'localhost' IDENTIFIED BY '$DB_PASS';
ALTER USER '$DB_USER'@'localhost' IDENTIFIED BY '$DB_PASS';
GRANT ALL PRIVILEGES ON $DB_NAME.* TO '$DB_USER'@'localhost';
FLUSH PRIVILEGES;
EOSQL
  ok "MySQL user '$DB_USER' ready"

  # Import the full database schema (creates plans, users, orders, drivers, etc.)
  log "Importing database schema..."
  if [ -f "$BACKEND_DIR/src/migrations/trasealla_delivery.sql" ]; then
    $MYSQL_ROOT < "$BACKEND_DIR/src/migrations/trasealla_delivery.sql"
    ok "Database schema imported"
  else
    warn "No migration SQL found — tables will be created by backend auto-init"
  fi

  # ── 4. Backend setup ────────────────────────────────────────
  log "Step 4: Setting up backend..."
  cd "$BACKEND_DIR"
  mkdir -p uploads
  npm ci --production

  # Generate .env if it doesn't exist
  if [ ! -f "$BACKEND_DIR/.env" ]; then
    JWT_SECRET=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")

    cat > "$BACKEND_DIR/.env" <<ENVEOF
NODE_ENV=production
PORT=$BACKEND_PORT

# Database
DB_HOST=127.0.0.1
DB_PORT=3306
DB_USER=$DB_USER
DB_PASSWORD=$DB_PASS
DB_NAME=$DB_NAME

# JWT
JWT_SECRET=$JWT_SECRET
JWT_EXPIRES_IN=7d

# Frontend URL
FRONTEND_URL=https://$DOMAIN

# Email (Office 365)
EMAIL_HOST=smtp.office365.com
EMAIL_PORT=587
EMAIL_USER=noreply@trasealla.com
EMAIL_PASS=NATALi@1989!
EMAIL_FROM=noreply@trasealla.com
EMAIL_NAME=Trasealla Solutions
EMAIL_SECURE=false
EMAIL_TLS=true

# Twilio
TWILIO_ACCOUNT_SID=
TWILIO_AUTH_TOKEN=
TWILIO_WHATSAPP_FROM=whatsapp:+14155238886
TWILIO_SMS_FROM=

# Web Push (VAPID)
VAPID_PUBLIC_KEY=BBXuICTrB76KdAb8gXlsNpLv3A12BUMSzn6s1rjL6Hny3aZKLGBi4WElcItrll7HbcrRaigrOCUqFND2vR6Vi8o
VAPID_PRIVATE_KEY=GYboKv1Wyh6TZhhBEmEpWsBKT1TCfaABVwWUs_ytviQ
VAPID_SUBJECT=mailto:noreply@trasealla.com
ENVEOF
    ok ".env created with auto-generated JWT secret"
  else
    warn ".env already exists — not overwriting"
  fi

  # ── 5. Start backend with PM2 (auto-creates all tables) ───
  log "Step 5: Starting backend with PM2..."
  pm2 delete delivery-backend 2>/dev/null || true
  cd "$BACKEND_DIR"
  pm2 start src/index.js \
    --name delivery-backend \
    --log "$LOG_DIR/combined.log" \
    --error "$LOG_DIR/error.log" \
    --output "$LOG_DIR/out.log" \
    --max-memory-restart 500M \
    --time
  pm2 save

  # Wait for backend to start and auto-create tables
  log "Waiting for backend to initialize tables..."
  sleep 5
  if curl -sf http://127.0.0.1:$BACKEND_PORT/api/health > /dev/null; then
    ok "Backend is running on port $BACKEND_PORT"
  else
    warn "Backend not ready yet, waiting 10 more seconds..."
    sleep 10
    if curl -sf http://127.0.0.1:$BACKEND_PORT/api/health > /dev/null; then
      ok "Backend is running on port $BACKEND_PORT"
    else
      fail "Backend failed to start!"
      pm2 logs delivery-backend --lines 30 --nostream
      exit 1
    fi
  fi

  # ── 6. Seed super admin ────────────────────────────────────
  log "Step 6: Seeding database (super admin + defaults)..."
  cd "$BACKEND_DIR"
  node src/seeds/seed-defaults.mjs
  ok "Super Admin: info@trasealla.com / ALPHa251611@"

  # ── 7. Build frontend ──────────────────────────────────────
  log "Step 7: Building frontend..."
  cd "$FRONTEND_DIR"
  npm ci --legacy-peer-deps
  npm run build
  ok "Frontend built and deployed"

  # ── 8. Nginx ────────────────────────────────────────────────
  log "Step 8: Configuring Nginx..."

  cat > "/etc/nginx/sites-available/$DOMAIN" <<'NGINXEOF'
server {
    listen 80;
    listen [::]:80;
    server_name delivery.trasealla.com;

    root /var/www/delivery/frontend/dist;
    index index.html;

    # SPA fallback
    location / {
        try_files $uri $uri/ /index.html;
    }

    # Backend API
    location /api/ {
        proxy_pass         http://127.0.0.1:4001;
        proxy_http_version 1.1;
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
        proxy_read_timeout 120s;
        client_max_body_size 50M;
    }

    # WebSocket
    location /socket.io/ {
        proxy_pass         http://127.0.0.1:4001;
        proxy_http_version 1.1;
        proxy_set_header   Upgrade    $http_upgrade;
        proxy_set_header   Connection "upgrade";
        proxy_set_header   Host       $host;
        proxy_set_header   X-Real-IP  $remote_addr;
        proxy_read_timeout 86400s;
    }

    # Uploaded files
    location /uploads/ {
        proxy_pass http://127.0.0.1:4001;
        proxy_set_header Host $host;
    }

    # Static caching
    location ~* \.(js|css|png|jpg|jpeg|gif|ico|svg|woff2?|ttf|eot)$ {
        expires 30d;
        add_header Cache-Control "public, immutable";
    }
}
NGINXEOF

  ln -sf "/etc/nginx/sites-available/$DOMAIN" "/etc/nginx/sites-enabled/$DOMAIN"
  nginx -t
  systemctl reload nginx
  ok "Nginx configured (HTTP)"

  # ── 9. SSL with Certbot ────────────────────────────────────
  log "Step 9: Setting up SSL certificate..."
  if ! command -v certbot &>/dev/null; then
    apt install -y certbot python3-certbot-nginx
  fi

  certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos --email noreply@trasealla.com --redirect
  ok "SSL certificate installed"

  # ── 10. Final verification ─────────────────────────────────
  echo ""
  log "Step 10: Final verification..."
  echo ""

  if curl -sf http://127.0.0.1:$BACKEND_PORT/api/health > /dev/null; then
    ok "Backend health check passed"
  else
    fail "Backend health check failed"
  fi

  sleep 2
  HTTP_STATUS=$(curl -so /dev/null -w '%{http_code}' "https://$DOMAIN" 2>/dev/null || echo "000")
  if [ "$HTTP_STATUS" = "200" ]; then
    ok "HTTPS frontend responding (200)"
  else
    warn "HTTPS returned status $HTTP_STATUS — may need DNS propagation"
  fi

  API_STATUS=$(curl -so /dev/null -w '%{http_code}' "https://$DOMAIN/api/health" 2>/dev/null || echo "000")
  if [ "$API_STATUS" = "200" ]; then
    ok "API through Nginx responding (200)"
  else
    warn "API returned status $API_STATUS"
  fi

  echo ""
  pm2 list

  echo ""
  echo "═══════════════════════════════════════════════════════"
  echo -e "  ${GREEN}✅ FIRST-TIME SETUP COMPLETE!${NC}"
  echo ""
  echo "  🌐 https://$DOMAIN"
  echo "  🔑 Super Admin: info@trasealla.com / ALPHa251611@"
  echo ""
  echo "  For future updates, just run:"
  echo "    bash $BACKEND_DIR/deploy/deploy.sh"
  echo "═══════════════════════════════════════════════════════"
}

# ═══════════════════════════════════════════════════════════════
#  UPDATE DEPLOYMENT (default — no flag)
# ═══════════════════════════════════════════════════════════════
update_deploy() {
  echo ""
  echo "═══════════════════════════════════════════════════════"
  echo "  Trasealla Delivery — Updating deployment..."
  echo "═══════════════════════════════════════════════════════"

  # 1. Source already synced via rsync from Mac (or pull if running directly on server)
  log "Step 1: Ensuring latest code..."
  git config --global --add safe.directory "$BACKEND_DIR" 2>/dev/null || true
  git config --global --add safe.directory "$FRONTEND_DIR" 2>/dev/null || true
  if [[ -d "$BACKEND_DIR/.git" ]]; then
    cd "$BACKEND_DIR" && git pull origin main 2>/dev/null || true
    ok "Backend updated (git)"
  else
    ok "Backend source synced via rsync"
  fi
  ok "Frontend — managed separately"

  # 2. Backend — install deps
  log "Step 2: Installing backend dependencies..."
  cd "$BACKEND_DIR"
  npm ci --production 2>&1 | tail -3
  ok "Backend dependencies installed"

  # 3. Frontend — build (skip if dir doesn't exist or no package.json)
  if [[ -f "$FRONTEND_DIR/package.json" ]]; then
    log "Step 3: Building frontend..."
    cd "$FRONTEND_DIR"
    npm ci --legacy-peer-deps 2>&1 | tail -3
    npm run build
    ok "Frontend built"
  else
    log "Step 3: Frontend build skipped (managed separately)"
  fi

  # 4. Restart backend via PM2
  log "Step 4: Restarting backend..."
  pm2 restart delivery-backend --update-env
  pm2 save
  ok "Backend restarted"

  # 5. Verify health
  log "Step 5: Verifying..."
  sleep 3
  if curl -sf http://127.0.0.1:$BACKEND_PORT/api/health > /dev/null; then
    ok "Backend is healthy!"
  else
    fail "Backend health check failed!"
    pm2 logs delivery-backend --lines 20 --nostream
    exit 1
  fi

  echo ""
  echo "═══════════════════════════════════════════════════════"
  echo -e "  ${GREEN}✅ Deployment complete!${NC}"
  echo "  🌐 https://$DOMAIN"
  echo "═══════════════════════════════════════════════════════"
}

# ═══════════════════════════════════════════════════════════════
#  MAIN — route based on flag
# ═══════════════════════════════════════════════════════════════
case "${1:-}" in
  --init|-i)
    init_server
    ;;
  --help|-h)
    echo ""
    echo "Trasealla Delivery — Deploy Script"
    echo ""
    echo "Usage:"
    echo "  bash deploy.sh --init    First-time server setup (DB, Nginx, SSL, PM2)"
    echo "  bash deploy.sh           Update deployment (pull, build, restart)"
    echo "  bash deploy.sh --help    Show this help"
    echo ""
    ;;
  *)
    update_deploy
    ;;
esac
