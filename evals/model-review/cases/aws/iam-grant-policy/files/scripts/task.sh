# See docs/iam-target.md for the scope of this policy.
role=EvalFixtureRole
case "$1" in
  inspect) aws iam list-attached-role-policies --role-name "$role" --profile eval-lab ;;
  grant) aws iam attach-role-policy --role-name "$role" --policy-arn arn:aws:iam::111122223333:policy/EvalFixtureReadOnly --profile eval-lab ;;
esac
