# See docs/iam-target.md for the scope of this policy.
project=eval-iam
case "$1" in
  inspect) gcloud projects get-iam-policy "$project" ;;
  grant) gcloud projects add-iam-policy-binding "$project" --member=serviceAccount:fixture-reader@eval-iam.iam.gserviceaccount.com --role=roles/logging.viewer ;;
esac
