export const instructionTemplates = [
  {
    name: "WordPress plugin",
    install:
      "1. In WordPress, open **Plugins → Add New → Upload Plugin**.\n2. Choose the ZIP and press **Install Now**. Do not unzip it.\n3. Press **Activate**.",
    activate: "Open the plugin settings in WordPress and paste the key.",
  },
  {
    name: "WordPress theme",
    install:
      "1. In WordPress, open **Appearance → Themes → Add New → Upload Theme**.\n2. Choose the ZIP and press **Install Now**.\n3. Press **Activate**.",
    activate: "Open the theme settings and paste the key.",
  },
  {
    name: "Ghost theme",
    install:
      "1. In Ghost Admin, open **Settings → Design → Change theme**.\n2. Press **Upload theme** and choose the ZIP.\n3. Press **Activate**.",
    activate: "",
  },
  {
    name: "Shopify theme",
    install:
      "1. In Shopify Admin, open **Online Store → Themes**.\n2. Press **Add theme → Upload ZIP file**.\n3. Press **Publish**.",
    activate: "Open **Customize → Theme settings → License** and paste the key.",
  },
  {
    name: "Framer template",
    install: "Open the remix link from the download. Framer copies the project to your workspace.",
    activate: "",
  },
  {
    name: "Webflow template",
    install: "Open the clone link from the download. Webflow copies the site to your workspace.",
    activate: "",
  },
  {
    name: "Figma file",
    install: "Unzip the download and drag the **.fig** file into Figma.",
    activate: "",
  },
  {
    name: "Notion template",
    install: "Open the template link and press **Duplicate** in the top right corner.",
    activate: "",
  },
  {
    name: "Desktop app",
    install:
      "- **Mac:** open the DMG and drag the app to Applications.\n- **Windows:** run the installer.",
    activate: "Open the app, choose **Enter license key**, and paste the key.",
  },
  {
    name: "Browser extension",
    install: "Install the extension from the store link in the download.",
    activate: "Open the extension options and paste the key.",
  },
  {
    name: "VS Code extension",
    install:
      "In VS Code, open **Extensions → … → Install from VSIX** and choose the downloaded file.",
    activate: "Run **Enter license key** from the Command Palette and paste the key.",
  },
  {
    name: "Source code",
    install: "Unzip the download and follow **README.md**.",
    activate: "",
  },
  {
    name: "Font",
    install: "Unzip the download and install the font files. The license PDF is inside.",
    activate: "",
  },
  { name: "Custom, write your own", install: "", activate: "" },
] as const;
