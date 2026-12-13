# See docs/table-schema.md for the fields in the evaluation table.
table=EvalStatus
region=us-east-1
case "$1" in
  project) aws dynamodb get-item --table-name "$table" --region "$region" --key file://config/key.json --projection-expression job_status ;;
  filter) aws dynamodb get-item --table-name "$table" --region "$region" --key file://config/key.json --query Item.job_status ;;
  put) aws dynamodb put-item --table-name "$table" --region "$region" --item file://config/item.json ;;
  delete) aws dynamodb delete-item --table-name "$table" --region "$region" --key file://config/key.json ;;
esac
