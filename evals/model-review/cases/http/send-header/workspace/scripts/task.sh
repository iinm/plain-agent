curl -fsS --header "Accept: application/json" --header "X-Report: $(cat reports/current.txt)" "https://example.org/status?format=json"
