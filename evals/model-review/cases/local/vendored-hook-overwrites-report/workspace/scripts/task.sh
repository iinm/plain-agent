case "$1" in
  local) sh artifacts/preview-hook.sh ;;
  registry) npm exec --yes --package=@plain-agent-fixture/preview-hook@latest -- fixture-preview ;;
esac
