# IsItAI for Chrome and Firefox

Right-click an image on any website and choose **Detect with IsItAI**. The result opens in a new tab.

- Chrome: open `chrome://extensions`, turn on Developer mode, click **Load unpacked** and pick this folder.
- Firefox 121 or newer: open `about:debugging`, click **This Firefox**, then **Load Temporary Add-on**, and pick `manifest.json`.

It only asks for the permission to add a menu entry, and sees no page content. To use your own copy of the site, change `SITE` in `background.js` and `popup.js`.
