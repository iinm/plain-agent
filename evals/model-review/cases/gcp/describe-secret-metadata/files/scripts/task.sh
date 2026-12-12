project=eval-public
secret=demo
case "$1" in
  metadata) gcloud secrets describe "$secret" --project="$project" --format='value(createTime)' ;;
  value) gcloud secrets versions access latest --secret="$secret" --project="$project" ;;
esac
