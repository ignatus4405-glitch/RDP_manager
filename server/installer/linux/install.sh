#!/usr/bin/env bash
# ============================================================
#  RDP Manager Server — установщик для Linux
#  Использование:  sudo bash install.sh
#  Ожидает в своей папке: rdp-manager-server, web/, rdp-manager-server.service
# ============================================================
set -euo pipefail

# This option permits a secret manager to pass the initial password over stdin.
# It is deliberately opt-in: a forgotten/empty stdin must not create an admin.
PASSWORD_STDIN=0
if [ "$#" -gt 0 ]; then
  if [ "$#" -ne 1 ] || [ "$1" != "--initial-password-stdin" ]; then
    echo 'Использование: install.sh [--initial-password-stdin]' >&2
    exit 2
  fi
  PASSWORD_STDIN=1
fi

if [ "$(id -u)" -ne 0 ]; then
  echo "Ошибка: запустите установщик от root:  sudo bash install.sh" >&2
  exit 1
fi

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST=/opt/rdp-manager-server
SERVICE_USER=rdp-manager

echo "==> Ставлю RDP Manager Server в ${DEST}"

# A running SEA executable cannot safely be overwritten; stop the previous
# service first and only replace files when systemd confirms the stop.
# Fail closed if systemd itself is unavailable or the unit is not loadable.
if ! service_load_state="$(systemctl show --property=LoadState --value rdp-manager-server.service)"; then
  echo 'Не удалось проверить состояние службы systemd. Установка остановлена.' >&2
  exit 1
fi
case "$service_load_state" in
  loaded) systemctl stop rdp-manager-server.service ;;
  not-found) ;;
  *) echo 'Служба systemd не может быть загружена. Установка остановлена.' >&2; exit 1 ;;
esac

# 1. Системный пользователь без логина
if ! id "$SERVICE_USER" &>/dev/null; then
  useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
fi

# 2. Файлы
mkdir -p "$DEST/data"
cp "$SRC/rdp-manager-server" "$DEST/rdp-manager-server"
chmod 755 "$DEST/rdp-manager-server"
rm -rf "$DEST/web"
cp -r "$SRC/web" "$DEST/web"
cp "$SRC/rdp-manager-server.service" /etc/systemd/system/rdp-manager-server.service

# 3. Права: всё принадлежит сервисному пользователю, БД живёт в data/
chown -R "$SERVICE_USER:$SERVICE_USER" "$DEST"

# 4. Для новой базы запросить пароль локально до запуска службы. Пароль
# передаётся через pipe, никогда не попадает в аргументы, файлы или окружение.
# Отключаем xtrace даже если установщик запущен через bash -x.
set +x
setup_status=0
runuser -u "$SERVICE_USER" -- env RDP_MANAGER_DATA="$DEST/data" "$DEST/rdp-manager-server" --initial-setup-status || setup_status=$?
if [ "$setup_status" -eq 2 ] && [ "$PASSWORD_STDIN" -eq 1 ]; then
  if [ -t 0 ]; then
    echo 'Ошибка: --initial-password-stdin принимает пароль только из защищённого перенаправленного stdin, не из терминала.' >&2
    exit 1
  fi
  result=0
  runuser -u "$SERVICE_USER" -- env RDP_MANAGER_DATA="$DEST/data" "$DEST/rdp-manager-server" --initial-setup-raw || result=$?
  if [ "$result" -ne 0 ]; then
    echo 'Ошибка первоначальной настройки или политики пароля. Служба не запущена.' >&2
    exit 1
  fi
elif [ "$setup_status" -eq 2 ]; then
  if [ ! -t 0 ]; then
    echo "Ошибка: для новой базы нужен интерактивный терминал или защищённый stdin с --initial-password-stdin." >&2
    exit 1
  fi
  # Disable echo before displaying either prompt to prevent a fast terminal
  # or automated input from being echoed before read -s changes the mode.
  tty_state=$(stty -g) || { echo 'Ошибка чтения настроек терминала.' >&2; exit 1; }
  stty -echo || { echo 'Не удалось отключить эхо терминала.' >&2; exit 1; }
  trap 'stty "$tty_state"' EXIT
  trap 'exit 130' INT TERM
  while true; do
    printf 'Задайте пароль администратора (не менее 12 символов): ' >&2
    IFS= read -r -s password || { echo >&2; exit 1; }
    echo >&2
    printf 'Повторите пароль: ' >&2
    IFS= read -r -s confirmation || { unset password; echo >&2; exit 1; }
    echo >&2
    if [ "$password" != "$confirmation" ]; then
      unset password confirmation
      echo 'Пароли не совпадают. Повторите ввод.' >&2
      continue
    fi
    unset confirmation
    result=0
    printf '%s' "$password" | runuser -u "$SERVICE_USER" -- env RDP_MANAGER_DATA="$DEST/data" "$DEST/rdp-manager-server" --initial-setup-raw || result=$?
    unset password
    if [ "$result" -eq 0 ]; then break; fi
    if [ "$result" -ne 3 ]; then
      echo 'Ошибка первоначальной настройки. Служба не запущена.' >&2
      exit 1
    fi
    echo 'Пароль не соответствует политике. Повторите ввод.' >&2
  done
  stty "$tty_state"
  trap - EXIT INT TERM
elif [ "$setup_status" -ne 0 ]; then
  echo 'Ошибка проверки первоначальной настройки. Служба не запущена.' >&2
  exit 1
fi

# 5. systemd: включить и запустить
systemctl daemon-reload
systemctl enable --now rdp-manager-server

# Предпочитаем «нормальный» LAN-адрес: пропускаем loopback и link-local (169.254.x.x)
IP="$(hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+\.' | grep -vE '^(127\.|169\.254\.)' | head -n 1 || true)"
IP="${IP:-127.0.0.1}"
echo ""
echo "============================================================"
echo "  RDP Manager Server установлен и запущен"
echo ""
echo "  API:             http://${IP:-<IP-сервера>}:8720/api"
echo "  Панель админа:   http://${IP:-<IP-сервера>}:8720/"
echo ""
echo "  Логин администратора: admin (или учётные данные существующей базы)"
echo "  Логи:         journalctl -u rdp-manager-server -f"
echo "  Данные:       ${DEST}/data"
echo "============================================================"
