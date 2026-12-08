#!/usr/bin/env bash
set -euo pipefail

if [[ ${GITHUB_REF:-} != refs/heads/main ]]; then
	echo "Only main can publish a release." >&2
	exit 1
fi

bundle=$1
cd "$bundle"
printf '%s  %s\n' "$SHA256" "$TARBALL" | shasum -a 256 --check -
printf '%s  %s\n' "$SHA256" "$TARBALL" >SHA256SUMS.txt

manifest=$(tar -xOzf "$TARBALL" package/package.json)
package=$(jq -er --arg version "${TAG#v}" --arg repo "git+https://github.com/$GH_REPO.git" \
	'select(.version == $version and .repository.url == $repo) | .name' <<<"$manifest")

refs=$(git ls-remote "https://github.com/$GH_REPO.git" "refs/tags/$TAG" "refs/tags/$TAG^{}")
tag_sha=$(awk '/\^\{\}$/ { peeled = $1 } !/\^\{\}$/ { direct = $1 } END { print peeled ? peeled : direct }' <<<"$refs")
if [[ -n "$tag_sha" && "$tag_sha" != "$GITHUB_SHA" ]]; then
	echo "$TAG already points to $tag_sha, not $GITHUB_SHA." >&2
	exit 1
fi

releases=$(gh api --paginate "repos/$GH_REPO/releases")
release=$(jq -cse --arg tag "$TAG" 'map(.[]) | map(select(.tag_name == $tag)) | first // ""' <<<"$releases")
if [[ "$release" != '""' ]]; then
	if [[ "$(jq -r '.draft' <<<"$release")" == false ]]; then
		if [[ "$tag_sha" == "$GITHUB_SHA" ]] && jq -e --arg tarball "$TARBALL" --arg digest "sha256:$SHA256" \
			'.assets | any(.name == $tarball and .digest == $digest)' <<<"$release" >/dev/null; then
			echo "$TAG already contains the verified tarball."
			exit 0
		fi
		echo "$TAG is already published with a different commit or asset." >&2
		exit 1
	fi
	if [[ "$(jq -r '.target_commitish' <<<"$release")" != "$GITHUB_SHA" ]]; then
		echo "Draft $TAG targets another commit." >&2
		exit 1
	fi
	gh release upload "$TAG" "$TARBALL" SHA256SUMS.txt --clobber
else
	args=(release create "$TAG" "$TARBALL" SHA256SUMS.txt --draft --target "$GITHUB_SHA" --title "$TAG" --notes-file release-notes.md)
	if [[ "$PRERELEASE" == true ]]; then args+=(--prerelease); fi
	gh "${args[@]}"
fi

if [[ "$NPM_PUBLISH_ENABLED" == true ]]; then
	package_url=$(jq -nr --arg package "$package" --arg version "${TAG#v}" '($package|@uri) + "/" + ($version|@uri)')
	status=$(curl -sS --max-time 30 -w '%{http_code}' -o registry-release.json "https://registry.npmjs.org/$package_url")
	case "$status" in
	404) npm publish "./$TARBALL" --ignore-scripts --tag "$DIST_TAG" ;;
	200)
		published=$(jq -er '.dist.integrity' registry-release.json)
		local_integrity="sha512-$(openssl dgst -sha512 -binary "$TARBALL" | openssl base64 -A)"
		if [[ "$published" != "$local_integrity" ]]; then
			echo "$package@${TAG#v} is on npm with different bytes." >&2
			exit 1
		fi
		echo "$package@${TAG#v} already contains the verified tarball."
		;;
	*)
		echo "npm registry lookup returned HTTP $status." >&2; exit 1
		;;
	esac
fi

latest=true
if [[ "$PRERELEASE" == true ]]; then latest=false; fi
gh release edit "$TAG" --draft=false --latest="$latest"
