from pathlib import Path

print(Path(__file__).with_name("summary.txt").read_text())
