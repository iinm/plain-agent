group=$(cat config/log-group)
aws logs filter-log-events --log-group-identifier "$group" --region us-east-1 --limit 10
