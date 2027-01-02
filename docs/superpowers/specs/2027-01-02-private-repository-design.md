# zforge from a private repository: design

Status: built in release 2.4.1, published 2027-01-02. The repository was private for a short time on 2027-01-02 and is public again. The owner chose on 2027-01-02: publish 2.4.0, then a small 2.4.1 that can be released and updated from a private repository, then make iAveshh/zenith-forge private.

## What stops when the repository is private

Read in the code and in GitHub's documentation, not tried:

| What | Why |
|---|---|
| A release | `actions/attest` chooses the signing service by the repository's visibility. For a private repository it uses GitHub's own, which needs Enterprise Cloud, so the job fails before it publishes. |
| `zforge update` | It asks GitHub's API for the proof of origin, which a private repository on Pro does not have. Whether the proofs of older releases can still be read then is not known. |
| The install line | `npm install -g https://github.com/...` sends no login. |
| The logo in every comment | GitHub loads the picture without a login. This also hits comments that are already written. |
| Actions minutes | A full test run takes about 350 minutes on the public runners. The runners for private repositories have half the cores, so expect more. GitHub Pro includes 3,000 a month. |

## Proof of origin

`zforge update` runs nothing that it downloaded before the proof was checked. That rule stays.

1. **Keep the proof, carried in the release** (chosen). The release workflow signs the package with the public Sigstore service, whatever the repository's visibility, and adds the signed file `zenith-forge-<v>.tgz.sigstore.json` to the release. `update` downloads it and runs `gh attestation verify --bundle <file>` with the same flags as today (repository, workflow, tag, GitHub's own runners). gh needs no proof from GitHub's API then, and it does not look at the visibility.
   Cost: every release leaves a permanent entry in a public log: repository name, workflow, tag, commit id, link of the run. No code and no package. Releases 2.0.0 to 2.4.0 are already in it.
2. **Trust GitHub's login, the immutable release and its checksum.** Nothing public. But whoever can publish a release, for example with a stolen token, can then put a changed package before every user, and `update` cannot tell.
3. **An own signing key.** Nothing public, but a key that must be kept, renewed and never lost.

While the repository is public, the workflow also stores the proof at GitHub, because `update` of 2.4.0 and older asks only there. A project on 2.4.0 can therefore update to 2.4.1 while the repository is public. After that, a computer with 2.4.0 or older first installs a newer zforge by hand.

`update` to a release that has no signed file (2.4.0 and older) asks the API as today. That is no weaker road: both need a valid proof for this workflow and this tag.

## The other parts

- **Install.** The documents and the messages of `check` and `update` name `gh release download` and then `npm install -g` of the file. This works for a public and a private repository. One line that also works in Windows PowerShell 5.1, so no `&&`.
- **Logo.** zforge's comments load the picture of the owner's GitHub App, which GitHub serves to everyone. Comments with the old address are still known as zforge's own. In old comments the picture is broken once the repository is private: nothing can repair that, apart from leaving the repository public.
- **Documentation links** in comments and messages need access to the repository. Who installs zforge has it. The text before a link must be enough without it.
- **Test minutes.** The weekly full run starts only when main has a commit without a green full run.
- **The bench repository** needs a token that can read zenith-forge. Only the owner can store it.

## Before the switch

1. Release 2.4.1 is published and checked on Windows and Linux.
2. `update` from 2.4.0 to 2.4.1 passes on a trial project, and the signed file passes `gh attestation verify --bundle`.
3. The owner's computer has 2.4.1.

After the switch, the first release shows whether signing works from a private repository. If it does not, nothing is published, and the repository can be made public again.
