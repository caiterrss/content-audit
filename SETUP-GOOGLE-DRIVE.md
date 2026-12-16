# Turn on "Choose from Google Drive"

This lets people pick the site map straight from Google Drive, sign in with their own Google account, and refresh it with one click. Nothing has to be made public.

It takes about 20 minutes, once. You need:

- the tool already live on GitHub Pages, so you know its address (for example `https://caiterrss.github.io`)
- a Google account that can create a Google Cloud project. If your organisation uses Google Workspace, your IT team may need to do this, or give you permission to.

## 1. Create a project

1. Go to [console.cloud.google.com](https://console.cloud.google.com) and sign in.
2. Open the project menu at the top, choose **New project**, call it `Content audit`, and choose **Create**.
3. Make sure the new project is selected in the menu at the top.

## 2. Turn on three APIs

Go to **APIs & Services > Library**. Search for each of these, open it and choose **Enable**:

- Google Picker API
- Google Sheets API
- Google Drive API

## 3. Set up the sign-in screen

1. Go to **APIs & Services > OAuth consent screen** (it may be called **Google Auth Platform > Branding**).
2. For **User type** (or **Audience**), choose **Internal** if you can. This means only people in your organisation can use it, and Google doesn't need to review the app. If Internal isn't offered, choose **External** and add each person who'll use the tool as a test user.
3. App name: `Content audit`. Add your email as the support and developer contact. Save.
4. Under **Scopes** (or **Data access**), add `.../auth/drive.file`. This only lets the tool open files someone picks, never the rest of their Drive.

## 4. Create the sign-in client

1. Go to **APIs & Services > Credentials > Create credentials > OAuth client ID**.
2. Application type: **Web application**. Name: `Content audit`.
3. Under **Authorised JavaScript origins**, add your GitHub Pages address, for example `https://caiterrss.github.io`. Use just the address, with no folder and no slash at the end.
4. Choose **Create** and copy the **Client ID**. It ends in `.apps.googleusercontent.com`.

## 5. Create an API key

1. Still in **Credentials**, choose **Create credentials > API key** and copy it.
2. Choose **Edit API key** (or open the key) and restrict it:
   - **Application restrictions:** Websites, then add `https://caiterrss.github.io/*` (your address with `/*` on the end).
   - **API restrictions:** Restrict key, then tick **Google Picker API**.
3. Save.

## 6. Find the project number

Go to the Google Cloud **Dashboard** (or **IAM & Admin > Settings**) and copy the **Project number**. It's all digits.

## 7. Add the three values to the tool

In the repo, open `docs/google-config.js`, choose the pencil icon to edit, and fill in:

```js
window.GOOGLE_CONFIG = {
  clientId: "123456789-abc.apps.googleusercontent.com",
  apiKey: "AIza...",
  appId: "123456789"
};
```

Commit the change. GitHub Pages updates in a minute or two.

These values are designed to sit in a public web page. The key only works from your GitHub Pages address, and people still have to sign in and pick a file they can already open.

## Using it

Choose **Add site map > Choose from Google Drive**, sign in, and pick the audit spreadsheet. The tool reads the tab called *Live site map*. If it can't find one, it asks which tab to use.

To get the latest version later, choose **Add site map > Refresh from Google Drive**.

## If something goes wrong

| What you see | What to check |
|---|---|
| "Google Drive isn't set up for this tool yet" | All three values in `docs/google-config.js` are filled in |
| The Google sign-in window says "origin mismatch" or "Error 400" | The address in step 4 exactly matches your GitHub Pages address, with no slash at the end |
| "This app is blocked" or "Access denied" | Your Workspace admin needs to allow the app, or add the person as a test user (step 3) |
| The picker opens but is blank, or says the developer key is invalid | The API key restriction in step 5 matches your address with `/*`, and the Picker API is enabled |
| "Google Drive said no" | The person can open the spreadsheet themselves in Google Drive |

The automatic checks on GitHub can't read a private Drive file. To run them on a new site map, upload a CSV copy to the repo as `data/site-map.csv`, as described in the README.
