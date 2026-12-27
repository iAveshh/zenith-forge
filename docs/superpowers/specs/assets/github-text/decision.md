**Your decision is needed** · May the leave export show who was sick, when anyone can download it?

> [!IMPORTANT]
> **To answer:** reply here with `/decide` and your choice, for example `/decide a`. zforge waits until then.

The export now shows the type of leave beside each name. "Sick" is health information, and anyone who can reach the server can download the file.

- **a)** Accept it: payroll needs the type.
- **b)** Accept it now, and limit who can download the file in a separate ticket.
- **c)** Do not merge until the download is limited.

<details>
<summary>What the reviewer saw</summary>

- `src/web/csv.ts`, line 15, adds the type to each row.
- `GET /export.csv` without signing in answered with `"Ben Okafor",2027-02-01,2027-02-02,2,sick,pending`.
- The pages already show the type. The spec names this risk and leaves the download as it is.

</details>

<sub>Only a new comment that starts with `/decide` counts, from a person with write access. From elsewhere on the pull request, write `/decide d-1` and your choice.</sub>

@@LOGO@@ **zforge**
