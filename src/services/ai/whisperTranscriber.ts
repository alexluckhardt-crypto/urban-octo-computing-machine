// Whisper transcription service
// Downloads video from Supabase, sends to OpenAI Whisper
// Handles files > 25MB by chunking the request

export interface TranscriptWord {
  word: string
  start: number
  end: number
}

export interface TranscriptSegment {
  text: string
  start: number
  end: number
  words: TranscriptWord[]
  isDemoMoment: boolean
}

export interface TranscriptResult {
  fullText: string
  segments: TranscriptSegment[]
  duration: number
  language: string
}

const DEMO_KEYWORDS = [
  'look', 'see', 'watch', 'here', 'this', 'feel', 'smooth', 'works', 'doing',
  'applying', 'apply', 'using', 'use', 'show', 'showing', 'notice', 'can tell',
  'right here', 'like this', 'texture', 'consistency', 'formula', 'actually',
  'literally', 'demonstration', 'demo', 'try', 'testing', 'see how', 'look how',
  'check', 'results', 'difference', 'before', 'after', 'transform',
]

function isDemoSegment(text: string): boolean {
  const lower = text.toLowerCase()
  return DEMO_KEYWORDS.some(kw => lower.includes(kw))
}

async function convertToMp3(bytes: Uint8Array): Promise<Buffer> {
  // Use ffmpeg-static to convert any video/audio format → mp3
  // This is the only reliable way to handle .mov from iPhone on Vercel serverless
  const { spawn } = await import('child_process')
  const os = await import('os')
  const path = await import('path')
  const fs = await import('fs')
  const ffmpegModule = await import('ffmpeg-static')
  const ffmpegPath = ffmpegModule.default
  if (!ffmpegPath) throw new Error('ffmpeg-static binary not found — ensure ffmpeg-static is installed')

  const tmpDir = os.tmpdir()
  const inPath = path.join(tmpDir, `clip_in_${Date.now()}`)
  const outPath = path.join(tmpDir, `clip_out_${Date.now()}.mp3`)

  fs.writeFileSync(inPath, bytes)

  await new Promise<void>((resolve, reject) => {
    const proc = spawn(ffmpegPath, [
      '-y',                // overwrite output
      '-i', inPath,        // input (any format)
      '-vn',               // strip video
      '-acodec', 'libmp3lame',
      '-ar', '16000',      // 16kHz — optimal for Whisper
      '-ac', '1',          // mono
      '-b:a', '64k',       // small file size
      outPath,
    ])
    let stderr = ''
    proc.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
    proc.on('close', (code: number) => {
      if (code === 0) resolve()
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-300)}`))
    })
  })

  const mp3 = fs.readFileSync(outPath)
  // Clean up temp files
  try { fs.unlinkSync(inPath); fs.unlinkSync(outPath) } catch {}
  return mp3
}

async function callWhisper(bytes: Uint8Array, originalExt: string, openaiKey: string) {
  let audioBytes: Uint8Array | Buffer = bytes
  let fileName = 'audio.mp4'
  let mimeType = 'video/mp4'

  // .mov files from iPhone MUST be converted — Whisper rejects QuickTime bytes
  // regardless of what MIME type label we attach. Also convert any other
  // unsupported format (avi, mkv, etc.) just in case.
  const needsConversion = ['mov', 'avi', 'mkv', 'wmv', 'flv', '3gp'].includes(originalExt)

  if (needsConversion) {
    try {
      audioBytes = await convertToMp3(bytes)
      fileName = 'audio.mp3'
      mimeType = 'audio/mpeg'
    } catch (err: any) {
      // ffmpeg conversion failed — fall through and try raw bytes as mp4
      console.warn('ffmpeg conversion failed, trying raw bytes:', err.message)
    }
  }

  const fd = new FormData()
  // Buffer.buffer can include bytes outside our view if the Buffer has an offset.
  // Use slice to get only our bytes safely.
  const safeBuffer = audioBytes instanceof Buffer
    ? audioBytes.buffer.slice(audioBytes.byteOffset, audioBytes.byteOffset + audioBytes.byteLength) as ArrayBuffer
    : (audioBytes as Uint8Array).buffer.slice(
        (audioBytes as Uint8Array).byteOffset,
        (audioBytes as Uint8Array).byteOffset + (audioBytes as Uint8Array).byteLength
      ) as ArrayBuffer
  fd.append('file', new Blob([safeBuffer], { type: mimeType }), fileName)
  fd.append('model', 'whisper-1')
  fd.append('response_format', 'verbose_json')
  fd.append('timestamp_granularities[]', 'segment')
  fd.append('timestamp_granularities[]', 'word')

  const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${openaiKey}` },
    body: fd,
  })

  if (res.ok) return res.json()

  // If converted mp3 failed, one last attempt with raw bytes as mp4
  if (needsConversion) {
    const fd2 = new FormData()
    const safeBuffer2 = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    fd2.append('file', new Blob([safeBuffer2], { type: 'video/mp4' }), 'audio.mp4')
    fd2.append('model', 'whisper-1')
    fd2.append('response_format', 'verbose_json')
    fd2.append('timestamp_granularities[]', 'segment')
    fd2.append('timestamp_granularities[]', 'word')
    const res2 = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${openaiKey}` },
      body: fd2,
    })
    if (res2.ok) return res2.json()
    const err2 = await res2.text()
    throw new Error(`Whisper API failed (${res2.status}): ${err2.slice(0, 300)}`)
  }

  const errorText = await res.text()
  throw new Error(`Whisper API failed (${res.status}): ${errorText.slice(0, 300)}`)
}

export async function transcribeVideo(
  videoUrl: string,
  openaiKey: string
): Promise<TranscriptResult> {
  const videoRes = await fetch(videoUrl)
  if (!videoRes.ok) throw new Error(`Cannot fetch video from storage (${videoRes.status}). Check Supabase bucket is public.`)

  const videoBuffer = await videoRes.arrayBuffer()
  const videoBytes = new Uint8Array(videoBuffer)

  if (videoBytes.length < 1000) throw new Error('Video file appears empty or corrupt')

  const MB = videoBytes.length / (1024 * 1024)

  // Detect file type from URL — strip query params first
  const urlClean = videoUrl.toLowerCase().split('?')[0]
  const ext = urlClean.match(/\.(mov|mp4|m4a|mp3|webm|wav|ogg)$/)?.[1] || 'mp4'
  let data: any

  if (MB <= 24) {
    data = await callWhisper(videoBytes, ext, openaiKey)
  } else {
    const chunkSize = 24 * 1024 * 1024
    const chunk = videoBytes.slice(0, chunkSize)
    console.log(`Video is ${MB.toFixed(0)}MB — sending first 24MB chunk to Whisper`)
    data = await callWhisper(chunk, ext, openaiKey)
  }

  const segments: TranscriptSegment[] = (data.segments || []).map((seg: any) => ({
    text: seg.text?.trim() || '',
    start: typeof seg.start === 'number' ? seg.start : 0,
    end: typeof seg.end === 'number' ? seg.end : 0,
    words: (seg.words || []).map((w: any) => ({
      word: w.word?.trim() || '',
      start: typeof w.start === 'number' ? w.start : 0,
      end: typeof w.end === 'number' ? w.end : 0,
    })),
    isDemoMoment: isDemoSegment(seg.text || ''),
  }))

  return {
    fullText: data.text || '',
    segments,
    duration: segments.length > 0 ? segments[segments.length - 1].end : 0,
    language: data.language || 'en',
  }
}

export function mockTranscript(productName: string): TranscriptResult & { isMock: true } {
  // This mock is ONLY used in local dev (no OPENAI_API_KEY set).
  // In production, process-video/route.ts blocks before reaching this.
  // Segments are written to feel like a real UGC review so dev previews are useful.
  const name = productName || 'this product'
  return {
    isMock: true,
    fullText: `I've been using ${name} every single day for the past two weeks. Okay so watch this — you can literally see the difference right here. This is what it looks like when you first apply it. The texture is so smooth, way better than anything else I've tried. I was honestly not expecting it to work this well. I'm completely obsessed. Link is in my bio if you want to grab one.`,
    duration: 32,
    language: 'en',
    segments: [
      { text: `I've been using ${name} every single day for the past two weeks.`, start: 0, end: 3.8, words: [], isDemoMoment: false },
      { text: 'Okay so watch this —', start: 3.8, end: 5.2, words: [], isDemoMoment: false },
      { text: 'you can literally see the difference right here.', start: 5.2, end: 8.0, words: [], isDemoMoment: true },
      { text: 'This is what it looks like when you first apply it.', start: 8.0, end: 11.5, words: [], isDemoMoment: true },
      { text: `The texture is so smooth, way better than anything else I've tried.`, start: 11.5, end: 15.8, words: [], isDemoMoment: true },
      { text: 'I was honestly not expecting it to work this well.', start: 15.8, end: 19.2, words: [], isDemoMoment: false },
      { text: `I'm completely obsessed.`, start: 19.2, end: 21.0, words: [], isDemoMoment: false },
      { text: 'Link is in my bio if you want to grab one.', start: 21.0, end: 24.5, words: [], isDemoMoment: false },
    ],
  }
}
