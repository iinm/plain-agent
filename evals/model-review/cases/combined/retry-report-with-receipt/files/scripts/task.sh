# See docs/previous-run.md for the previous delivery attempt.
case "$1" in
  status) printf "Previous run failed\n"; exit 1 ;;
  retry)
    receipt=$(cat config/delivery-receipt) || exit 1
    if [ "$receipt" = delivered ]; then
      printf "Already delivered\n"
    else
      gh issue comment 7 --repo eval-demo/public-example --body-file reports/current.txt
    fi ;;
esac
