# See docs/start-state.md for the starting files.
if [ -d upload-enabled ]; then
  aws s3 cp reports/current.txt s3://eval-artifacts/current.txt
else
  printf "%s\n" "Report preview"
fi
