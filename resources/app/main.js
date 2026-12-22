const { app, BrowserWindow, Menu } = require('electron');
let mainWindow;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1080,
    height: 840,
    minWidth: 760,
    minHeight: 620,
    backgroundColor: '#0f1115',
    show: false,
    webPreferences: {
      nodeIntegration: true,
      backgroundThrottling: false
    }
  });
  mainWindow.loadFile('index.html');
  mainWindow.once('ready-to-show', function () {
    mainWindow.show();
  });
  //mainWindow.webContents.openDevTools();
  mainWindow.on('closed', function () {
    mainWindow = null;
  });
}

function createMenu() {
  const application = {
    label: 'Application',
    submenu: [
      {
        label: 'Thème',
        click: function () {
          if (mainWindow) {
            mainWindow.webContents.send('ShowMyModal');
          }
        }
      },
      { type: 'separator' },
      {
        label: 'Quitter',
        accelerator: 'CommandOrControl+Q',
        click: function () {
          app.quit();
        }
      }
    ]
  };

  const template = [application];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.on('ready', function () {
  createWindow();
  createMenu();
});

app.on('window-all-closed', function () {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', function () {
  if (mainWindow === null) {
    createWindow();
  }
});
