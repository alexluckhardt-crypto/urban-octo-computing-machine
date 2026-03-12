/** @type {import('next').NextConfig} */
const nextConfig = {
  images: {
    remotePatterns: [
      { protocol: 'https', hostname: '*.supabase.co' },
      { protocol: 'https', hostname: '*.creatomate.com' },
      { protocol: 'https', hostname: 'cdn.creatomate.com' },
    ],
  },
  experimental: {
    serverActions: {
      bodySizeLimit: '500mb',
    },
    serverComponentsExternalPackages: ['ffmpeg-static'],
  },
  // Explicitly include the ffmpeg binary in the Vercel function bundle.
  // Without this, Vercel's file tracer misses binary executables and
  // the Lambda deploys without ffmpeg — causing silent fallback to raw bytes.
  outputFileTracingIncludes: {
    '/api/process-video': ['./node_modules/ffmpeg-static/ffmpeg*'],
  },
  webpack: (config, { isServer }) => {
    if (isServer) {
      // Tell webpack not to bundle ffmpeg-static — leave it as a native require
      // so the binary path resolves correctly at runtime on the Lambda filesystem.
      config.externals = [...(config.externals || []), 'ffmpeg-static']
    }
    return config
  },
}

module.exports = nextConfig
