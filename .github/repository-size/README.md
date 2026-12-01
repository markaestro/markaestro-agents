# Repository size guard

The check evaluates each new commit on pushes and pull requests. Avoid adding generated media under paths listed in `policy.json`, installed dependency caches, mobile installers, and other generated output. Keep release and QA artifacts in private storage and use Git LFS for approved large runtime assets. The Git limits are 20 MiB per regular file and 50 MiB across distinct changed blobs in a push or pull request. Existing tracked files only enter the check if a new commit changes them. Git LFS pointer sizes count toward the Git limit. LFS payload storage is tracked separately.

Run `python3 .github/repository-size/check.py BASE HEAD` before pushing to catch issues locally. BASE is the target branch's commit or the previous pushed commit, and HEAD is the tip of your change.
