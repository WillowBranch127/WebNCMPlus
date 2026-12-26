'use strict'
/** 应用菜单：音乐应用用得上的项 + ⌘, 打开偏好设置。 */

const { Menu, app } = require('electron')

function build ({ app: electronApp, cfg, getWin, openSettings }) {
  const isMac = process.platform === 'darwin'
  const a = electronApp || app

  const template = [
    ...(isMac
      ? [{
          label: a.name,
          submenu: [
            { role: 'about', label: `关于 ${a.name}` },
            { type: 'separator' },
            {
              label: '偏好设置…',
              accelerator: 'CommandOrControl+,',
              click: () => openSettings?.()
            },
            { type: 'separator' },
            { role: 'hide', label: `隐藏 ${a.name}` },
            { role: 'hideOthers', label: '隐藏其他' },
            { role: 'unhide', label: '全部显示' },
            { type: 'separator' },
            { label: `退出 ${a.name}`, accelerator: 'Command+Q', click: () => a.quit() }
          ]
        }]
      : [{
          label: '文件',
          submenu: [
            { label: '偏好设置…', accelerator: 'Control+,', click: () => openSettings?.() },
            { type: 'separator' },
            { role: 'quit', label: '退出' }
          ]
        }]),
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '播放',
      submenu: [
        {
          label: '播放 / 暂停',
          click: () => getWin()?.webContents.executeJavaScript(
            `(()=>{const a=document.querySelector('audio');if(!a)return;if(a.paused)a.play().catch(()=>{});else a.pause()})()`
          ).catch(() => {})
        },
        {
          label: '下一首',
          click: () => getWin()?.webContents.executeJavaScript(
            `(()=>{const s=document.querySelector('.btns .nxt,[data-action="next"]');if(s)s.click()})()`
          ).catch(() => {})
        },
        {
          label: '上一首',
          click: () => getWin()?.webContents.executeJavaScript(
            `(()=>{const s=document.querySelector('.btns .prv,[data-action="prev"]');if(s)s.click()})()`
          ).catch(() => {})
        }
      ]
    },
    {
      label: '页面',
      submenu: [
        {
          label: '回到播放器首页',
          accelerator: 'CommandOrControl+Shift+H',
          click: () => {
            const win = getWin()
            if (win && !win.isDestroyed()) win.loadURL(cfg.app.url)
          }
        },
        { type: 'separator' },
        { role: 'reload', label: '重新加载' },
        { role: 'forceReload', label: '强制重新加载' }
      ]
    },
    {
      label: '显示',
      submenu: [
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
        { role: 'toggleDevTools', label: '开发者工具' }
      ]
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        // ⌘W 关闭窗口。窗口的 close 处理器会拦截成 hide()，
        // 所以效果与点红色按钮一致：窗口收起，应用与播放继续
        { role: 'close', label: '关闭窗口', accelerator: 'CommandOrControl+W' },
        ...(isMac
          ? [{ type: 'separator' }, { role: 'front', label: '前置全部窗口' }]
          : [])
      ]
    }
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

module.exports = { build }
