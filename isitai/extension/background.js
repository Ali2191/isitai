// Right-click an image to open its result on the IsItAI website. The extension reads nothing on the page.

const SITE = 'https://isitai-gilt.vercel.app'

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'isitai-detect-image',
    title: 'Detect with IsItAI',
    contexts: ['image'],
  })
  chrome.contextMenus.create({
    id: 'isitai-detect-page',
    title: 'Open IsItAI',
    contexts: ['page'],
  })
})

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const url = info.srcUrl || info.linkUrl
  const target = url
    ? `${SITE}/?url=${encodeURIComponent(url)}&auto=1&source=extension`
    : SITE
  chrome.tabs.create({ url: target, active: true })
})
