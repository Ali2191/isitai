const SITE = 'https://isitai-gilt.vercel.app'

function open() {
  const link = document.getElementById('u').value.trim()
  chrome.tabs.create({ url: link ? `${SITE}/?url=${encodeURIComponent(link)}&auto=1&source=extension` : SITE })
}

document.getElementById('go').addEventListener('click', open)
document.getElementById('u').addEventListener('keydown', event => { if (event.key === 'Enter') open() })
