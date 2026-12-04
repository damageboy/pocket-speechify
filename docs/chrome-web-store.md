# Publish an existing Pocket Speechify release to the Chrome Web Store

Do the Google and GitHub setup once. After that, choose a release tag in GitHub Actions when you want to submit an update. Neither pushing a tag nor creating a GitHub Release submits anything to Chrome.

## 1. Create the Google Cloud identity

1. Sign in to the [Google Cloud Console](https://console.cloud.google.com/). In the project picker at the top, select a project you administer, or choose **New project**, create one (for example, `Pocket Speechify releases`), and select it. Copy its **Project ID** from the project picker; this is not the display name or the numeric project number.
2. In **APIs & Services → Library**, enable each of these APIs in that project: [Chrome Web Store API](https://console.cloud.google.com/apis/library/chromewebstore.googleapis.com), [IAM API](https://console.cloud.google.com/apis/library/iam.googleapis.com), [IAM Service Account Credentials API](https://console.cloud.google.com/apis/library/iamcredentials.googleapis.com), and [Security Token Service API](https://console.cloud.google.com/apis/library/sts.googleapis.com). If a page shows **Manage** instead of **Enable**, it is already enabled.
3. Open [IAM & Admin → Service Accounts](https://console.cloud.google.com/iam-admin/serviceaccounts) and click **Create service account**. Set **Service account ID** to `chrome-store-publisher`, enter a display name, and click **Create and continue**. Leave the optional roles and users blank; click **Done**. Copy the email ending in `.iam.gserviceaccount.com`. **Do not create a key, OAuth client, or consent screen.**

## 2. Authorize that identity for your existing listing

1. Sign in to the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole/) with the account you used to publish. Select the publisher that owns **Pocket Speechify**. This dashboard is separate from Google Cloud.
2. Open **Account**, find the **Service account** field, enter the service account email from step 1, and save. This authorizes the account for the **publisher**, not just this extension. Google currently allows one linked service account per publisher: if a different email is already there, stop rather than replacing another integration.
3. Open **Publisher → Settings** and copy **Publisher ID**. Then open **Items → Pocket Speechify → Package** and copy the **Item ID** (the 32-letter extension ID). Use the store listing's ID, not the ID of a locally loaded build. Note the currently published version.

## 3. Let only the publishing workflow use the service account

In the **Google Cloud Console**, click **Activate Cloud Shell** (`>_`, top right). Choose **Continue / Authorize** if prompted. This is a terminal in the browser; nothing needs installing on your machine. Run the block below **once**, replacing `YOUR_PROJECT_ID` first. It creates a dedicated identity pool and provider and grants impersonation **on the service account**, not across your project. Run it as a project administrator; the publishing service account itself needs no project-wide roles.

```bash
(
  set -eu
  PROJECT_ID='YOUR_PROJECT_ID'
  PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')
  ACCOUNT="chrome-store-publisher@${PROJECT_ID}.iam.gserviceaccount.com"
  POOL="projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/pocket-speechify"

  gcloud iam workload-identity-pools create pocket-speechify --location=global \
    --project="$PROJECT_ID" --display-name='Pocket Speechify releases'

  gcloud iam workload-identity-pools providers create-oidc github --location=global \
    --project="$PROJECT_ID" --workload-identity-pool=pocket-speechify \
    --display-name='GitHub Actions' --issuer-uri='https://token.actions.githubusercontent.com' \
    --attribute-mapping='google.subject=assertion.sub,attribute.repository_id=assertion.repository_id,attribute.owner_id=assertion.repository_owner_id,attribute.workflow_ref=assertion.workflow_ref,attribute.environment=assertion.environment,attribute.event_name=assertion.event_name' \
    --attribute-condition="attribute.owner_id == '125730' && attribute.repository_id == '1183540703' && attribute.workflow_ref == 'damageboy/pocket-speechify/.github/workflows/publish-chrome.yml@refs/heads/master' && attribute.environment == 'chrome-web-store' && attribute.event_name == 'workflow_dispatch'"

  gcloud iam service-accounts add-iam-policy-binding "$ACCOUNT" --project="$PROJECT_ID" \
    --role=roles/iam.workloadIdentityUser \
    --member="principalSet://iam.googleapis.com/${POOL}/attribute.repository_id/1183540703"

  printf 'WIF_PROVIDER=%s/providers/github\nCWS_SERVICE_ACCOUNT=%s\n' "$POOL" "$ACCOUNT"
)
```

Copy the two values printed at the end. The numeric IDs in the condition are the GitHub owner and repository IDs for `damageboy/pocket-speechify`; leave them as written. The provider accepts only manual runs of the named workflow from `master` in the named environment. It does not trust a fork, a PR, or a workflow from the tag being uploaded. If a command fails, inspect its error and resume at that command rather than deleting an existing pool or broadening the condition.

## 4. Enter the four values in GitHub

Open [repository environments](https://github.com/damageboy/pocket-speechify/settings/environments) → **New environment** → name it **`chrome-web-store`**. Under **Deployment branches and tags**, select **Selected branches and tags** and add a **branch** rule for `master`. Optionally add a required reviewer if you want a second person to approve submissions.

Under **Environment variables** (not secrets), add:

| Name | Value |
| --- | --- |
| `WIF_PROVIDER` | Full `projects/NUMBER/locations/global/workloadIdentityPools/pocket-speechify/providers/github` printed by Cloud Shell |
| `CWS_SERVICE_ACCOUNT` | Email printed by Cloud Shell and saved in the Web Store dashboard |
| `CWS_PUBLISHER_ID` | Publisher ID from **Publisher → Settings** |
| `CWS_EXTENSION_ID` | Item ID from the published listing's **Package** tab |

## 5. Submit an update

Once the workflow is on `master`, wait for the normal tagged build to finish creating the GitHub Release. In **Actions → Publish to Chrome Web Store → Run workflow**, leave **Use workflow from** set to **`master`**. In the separate **tag** field, enter the existing release tag (for example, `v1.2.3`). Choose a version newer than the live one. Click **Run workflow** only when you intend to submit that ZIP; this is not a dry run.

The job downloads the exact release ZIP, checks its manifest version, reads the live listing, uploads the ZIP, waits for upload processing, then submits it for normal review. Read the **job summary** for Google's returned state. **`PENDING_REVIEW` is success, not live publication**: after approval Google publishes with the listing's existing visibility and rollout settings. Check the item's status in the Developer Dashboard. Do not edit or upload another draft there while a run is in progress.

- **Authentication denied:** allow a few minutes for new IAM settings to propagate. Check the full provider name (uses the project **number**), service account binding, environment name, and `master` branch. Do not fix a mismatch by granting Owner.
- **Store API 403 or 404:** check that the Web Store API is enabled in the service account's project, that the dashboard saved the same account email, and that both IDs belong to the same publisher.
- **Upload or submission failed or timed out:** inspect the run log and the item's **Package** and review status before retrying. A ZIP may already be uploaded or a submission accepted even if the runner lost the response. Resolve dashboard warnings or required listing/privacy changes; do not blindly re-upload the same version.

References: [Google: service accounts for the Web Store](https://developer.chrome.com/docs/webstore/service-accounts) · [Google: Web Store API publishing workflow](https://developer.chrome.com/docs/webstore/using-api) · [Google: workload identity for deployment pipelines](https://cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines).
