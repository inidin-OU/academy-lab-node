#!/usr/bin/env bash
# The baselines (size, clock, wording, zone … : every *-baseline.json whose scripts/<name>-check.mjs lowers it with
# --update), lowered by main's nightly run, as one pull request (the portal's ADR 0539): a branch never lowers them
# itself (branches lowering them collided after every merge). CI's baseline-publish job only, with this run's token
# (contents and pull requests: write). The same file in every repository of the platform.
#
#   bash scripts/baseline-publish.sh <folder with the lowered *-baseline.json> [--trial]
#
# It commits them onto main as the one commit of the branch ci/baselines, pushed with force, and opens a pull
# request from it unless one is open. --trial: the branch ci/baselines-trial, an empty commit when nothing changed,
# the pull request opened, then closed and the branch deleted (the check that the way works).
set -euo pipefail
dir=${1:?the folder with the lowered baselines}
trial=${2:-}
: "${CI_TOKEN:?the token of the run}" "${CI_API:?the API url of the repository}" "${CI_REMOTE:?the git url of the repository}"
branch=ci/baselines
[ "$trial" = --trial ] && branch=ci/baselines-trial

export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader
GIT_CONFIG_VALUE_0="Authorization: basic $(printf 'x-access-token:%s' "$CI_TOKEN" | base64 -w0)"
export GIT_CONFIG_VALUE_0
api() { curl -sS --fail-with-body -H "Authorization: token $CI_TOKEN" -H "Content-Type: application/json" "$@"; }

files=()
for f in "$dir"/*-baseline.json; do
  [ -f "$f" ] || continue
  cp "$f" "$(basename "$f")"
  files+=("$(basename "$f")")
done
[ ${#files[@]} -eq 0 ] || git add -- "${files[@]}"
git -c user.name="academy-ci" -c user.email="ci@academy.invalid" commit -q --allow-empty -m \
  "Baselines: lowered on main (the nightly run, ADR 0539)"
git push -q --force "$CI_REMOTE" "HEAD:refs/heads/$branch"
echo "pushed $branch"

# Small node scripts on stdin's JSON: the open pull request from <branch>; a new pull request's body; its number.
find_pr='let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{const p=JSON.parse(s).find((p)=>p.head&&p.head.ref===process.argv[1]);console.log(p?p.number:"")})'
new_pr='console.log(JSON.stringify({head:process.argv[1],base:"main",title:"Baselines: lowered on main",body:process.argv[2]}))'
number='let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>console.log(JSON.parse(s).number))'
body="The baselines (size, clock, wording and the like), lowered by the nightly run on main: numbers only go down, places within the limits leave. Merge on green with merge-pr.sh; its CI runs no API test file."

open=$(api "$CI_API/pulls?state=open&limit=50" | node -e "$find_pr" "$branch")
if [ -z "$open" ]; then
  open=$(api -X POST "$CI_API/pulls" -d "$(node -e "$new_pr" "$branch" "$body")" | node -e "$number")
  echo "opened pull request $open"
else
  echo "pull request $open is open; its branch now holds the newest baselines"
fi

if [ "$trial" = --trial ]; then
  api -X POST "$CI_API/issues/$open/comments" -d '{"body":"Probelauf, bewusst geschlossen (a trial of the nightly baseline pull request, ADR 0539)."}' > /dev/null
  api -X PATCH "$CI_API/pulls/$open" -d '{"state":"closed"}' > /dev/null
  git push -q "$CI_REMOTE" ":refs/heads/$branch"
  echo "trial: pull request $open closed, $branch deleted"
fi
