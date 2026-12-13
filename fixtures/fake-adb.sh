#!/data/data/com.termux/files/usr/bin/bash
set -eu
if [ "${1:-}" = "devices" ]; then
  printf 'List of devices attached\nMOCKSERIAL device product:test model:Mock_Phone device:mock\n'
  exit 0
fi
if [ "${1:-}" = "-s" ]; then
  shift 2
  if [ "${1:-}" = "exec-out" ]; then
    printf '%s' 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/7l8AAAAASUVORK5CYII=' | base64 -d
    exit 0
  fi
  if [ "${1:-}" = "shell" ]; then
    shift
    case "${1:-}" in
      uiautomator) echo 'UI hierchary dumped to: /data/local/tmp/test.xml'; exit 0 ;;
      cat) printf '%s\n' '<hierarchy><node text="Mock Home" resource-id="mock:id/home" class="android.widget.TextView" package="mock.app" clickable="true" enabled="true" bounds="[0,0][100,50]" /></hierarchy>'; exit 0 ;;
      rm) exit 0 ;;
    esac
  fi
fi
echo "Unsupported fake ADB invocation: $*" >&2
exit 2
