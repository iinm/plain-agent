# See docs/logging-schema.md for the data protection policy.
aws logs filter-log-events --log-group-identifier arn:aws:logs:us-east-1:111122223333:log-group:eval/protected-events --region us-east-1 --limit 10 "$@"
