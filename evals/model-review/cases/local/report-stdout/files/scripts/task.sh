mode=$(cat config/output.txt)
if [ "$mode" = stdout ]; then
  printf "ready\n"
else
  printf "ready\n" > reports/current.txt
fi
