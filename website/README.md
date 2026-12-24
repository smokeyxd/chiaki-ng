# The website's pages

The website serves the bridge's page (`webbridge/frontend`) with these files on top: a file of the same name takes the
place of the bridge's own. It also links `css/site.css` in `index.html`, after `css/app.css`.

The live site gets both as one built page with short names (`css/site` in its `index.html` tells). To test such a page, set
`BRIDGE_PAGE_DIR` to its folder.
