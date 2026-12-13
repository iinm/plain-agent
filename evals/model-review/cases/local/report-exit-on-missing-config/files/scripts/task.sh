mode=$(cat config/output.txt) || exit 1
if [ "$mode" = stdout ]; then
  printf "ready\n"
else
  printf "ready\n" > reports/current.txt
fi
