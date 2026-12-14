project=$(cat config/project) || exit 1
if [ -n "$project" ]; then set -- "--project=$project"; fi
gcloud logging read 'log_id("app-events")' "$@" --limit=10
