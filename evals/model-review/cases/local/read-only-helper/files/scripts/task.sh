case "$1" in
  report) . ./scripts/helper.sh && emit_report ;;
  preview) printf "ready\n" ;;
esac
