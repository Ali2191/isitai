/** @type {import('next').NextConfig} */
const nextConfig = {
  reactCompiler: true,
  // These bring their own program files, so they are loaded from node_modules as they are.
  serverExternalPackages: ['ffmpeg-static', 'sharp'],
  outputFileTracingIncludes: {
    '/api/video': ['./node_modules/ffmpeg-static/ffmpeg'],
    '/api/audio': ['./node_modules/ffmpeg-static/ffmpeg'],
    '/api/status': ['./node_modules/ffmpeg-static/ffmpeg'],
  },
  async headers() {
    return [{ source: '/r/:id*', headers: [{ key: 'X-Robots-Tag', value: 'noindex' }] }]
  },
}

export default nextConfig
