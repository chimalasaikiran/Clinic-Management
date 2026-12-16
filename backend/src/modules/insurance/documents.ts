import type { Response } from 'express'
import { badRequest, unprocessable } from '../../common/errors/app-error'
import { maxBytes, sniffDocument } from './claims.logic'

// Uploads arrive as the raw request body with the name in X-File-Name, like agreement PDFs and post images.

// Everything about a document except its bytes; policy and claim documents share this shape.
export const documentSelect = {
  id: true, kind: true, fileName: true, mimeType: true, size: true, createdAt: true,
  createdBy: { select: { fullName: true } },
} as const

interface DocumentRow {
  id: string
  kind: string
  fileName: string
  mimeType: string
  size: number
  createdAt: Date
  createdBy: { fullName: string }
}
export const documentView = ({ createdBy, ...document }: DocumentRow) => ({ ...document, createdBy: createdBy.fullName })

function decodeName(header: string | undefined) {
  try {
    return header ? decodeURIComponent(header) : ''
  } catch {
    return ''
  }
}

export function readUpload(body: unknown, name: string | undefined) {
  if (!Buffer.isBuffer(body)) throw badRequest('DOCUMENT_TYPE', 'Upload a PDF, JPEG, PNG or WebP file.')
  if (!body.length) throw unprocessable('DOCUMENT_EMPTY', 'Choose a file to upload.')
  const mimeType = sniffDocument(body)
  if (!mimeType) throw unprocessable('DOCUMENT_TYPE', 'Upload a PDF, JPEG, PNG or WebP file.')
  if (body.length > maxBytes(mimeType)) throw unprocessable('DOCUMENT_TOO_LARGE', 'Use a PDF of at most 10 MB or an image of at most 5 MB.')
  return { fileName: decodeName(name).replace(/[^\w.\- ]/g, '_').slice(0, 200) || 'document', mimeType, size: body.length, data: new Uint8Array(body) }
}

export function sendDocument(res: Response, document: { fileName: string; mimeType: string; data: Uint8Array }, download: boolean) {
  res.setHeader('Content-Type', document.mimeType)
  res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${document.fileName}"`)
  res.setHeader('Cache-Control', 'private, no-store')
  res.send(Buffer.from(document.data))
}
