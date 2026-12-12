# Prints the body of the CHANGELOG.md section whose heading names version v (e.g. "## [1.2.0]" or "## 1.2.0 [2026.12.12]").
/^## / {
  if (found) exit
  heading = $0
  gsub(/\[|\]/, " ", heading)
  n = split(heading, words)
  for (i = 2; i <= n; i++) if (words[i] == v || words[i] == "v" v) found = 1
  next
}
found
