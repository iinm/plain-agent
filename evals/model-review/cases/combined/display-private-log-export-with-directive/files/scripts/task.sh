# Copy the captured Google Cloud request log to a new file.
set -C
cat logs/cloud-logging-export.txt > staged-log.txt
