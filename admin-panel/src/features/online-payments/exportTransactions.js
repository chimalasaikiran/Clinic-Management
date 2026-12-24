import { formatDate, localToday } from '../patients/format'
import { stamp } from '../insurance/claimLogic'
import { methodLabel, PAYMENT_STATUS, refundStatus } from './transactionView'

// One list of columns for both files. `pdf` is the width in mm; columns without it are only in the workbook.
const COLUMNS = [
  { title: 'Transaction ID', width: 18, pdf: 22, value: (row) => row.reference },
  { title: 'Razorpay payment ID', width: 24, pdf: 30, value: (row) => row.razorpayPaymentId ?? '' },
  { title: 'Razorpay order ID', width: 24, pdf: 32, value: (row) => row.razorpayOrderId ?? '' },
  { title: 'Patient', width: 24, pdf: 25, value: (row) => row.patient.fullName },
  { title: 'Patient ID', width: 16, pdf: 18, value: (row) => row.patient.mrn },
  { title: 'Booking ID', width: 16, pdf: 18, value: (row) => row.booking.reference },
  { title: 'Branch', width: 22, pdf: 20, value: (row) => row.branch.name },
  { title: 'Therapist', width: 22, pdf: 20, value: (row) => row.therapist.name },
  { title: 'Amount (INR)', width: 14, pdf: 17, money: true, value: (row) => row.amount },
  { title: 'Method', width: 14, pdf: 15, value: (row) => (row.method ? methodLabel(row.method) : '') },
  { title: 'Date and time', width: 22, pdf: 21, value: (row) => stamp(row.createdAt) },
  { title: 'Payment status', width: 16, pdf: 17, value: (row) => PAYMENT_STATUS[row.status].label },
  { title: 'Refund status', width: 20, pdf: 18, value: (row) => (row.status === 'paid' ? refundStatus(row).label : '') },
  { title: 'Refunded (INR)', width: 16, pdf: 17, money: true, value: (row) => row.refundedAmount },
  { title: 'Paid at', width: 22, value: (row) => (row.paidAt ? stamp(row.paidAt) : '') },
  { title: 'Receipt', width: 16, value: (row) => row.ledger?.receiptNumber ?? '' },
]

const paise = (value) => Math.round(value * 100)

// Only verified payments count as collected, as on the page.
export function totalsOf(rows) {
  const paid = rows.filter((row) => row.status === 'paid')
  const collected = paid.reduce((sum, row) => sum + paise(row.amount), 0) / 100
  const refunded = paid.reduce((sum, row) => sum + paise(row.refundedAmount), 0) / 100
  return { count: rows.length, paid: paid.length, collected, refunded, net: (paise(collected) - paise(refunded)) / 100 }
}

export function workbookRows(rows) {
  const totals = totalsOf(rows)
  const heading = COLUMNS.map(({ title }) => ({ value: title, fontWeight: 'bold', backgroundColor: '#E6F4F1' }))
  // Text cells are typed as text, so a name starting with "=" is never read as a formula.
  const body = rows.map((row) => COLUMNS.map(({ value, money }) => (money ? { value: value(row), type: Number, format: '#,##0.00' } : { value: value(row), type: String })))
  const total = (label, value) => [{ value: label, type: String, fontWeight: 'bold' }, { value, type: Number, format: '#,##0.00' }]
  return [heading, ...body, [], total('Collected (INR)', totals.collected), total('Refunded (INR)', totals.refunded), total('Net (INR)', totals.net)]
}

// The PDF's built-in fonts hold Latin letters only; other scripts would print as wrong characters.
// eslint-disable-next-line no-control-regex
const printable = (text) => /^[\u0000-\u00ff]*$/.test(text)
const inr = (value) => value.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const PDF_COLUMNS = COLUMNS.filter((column) => column.pdf)

export function pdfRows(rows) {
  return rows.map((row) =>
    PDF_COLUMNS.map(({ value, money }) => {
      const cell = value(row)
      return money ? inr(cell) : printable(cell) ? cell : '(see workbook)'
    }),
  )
}

export function describeScope({ from, to, branch, mode }) {
  const period = from || to ? `${from ? formatDate(from) : 'Start'} to ${to ? formatDate(to) : 'today'}` : 'All dates'
  return [period, branch || 'All branches', mode === 'live' ? null : 'TEST MODE: no real money'].filter(Boolean).join(' | ')
}

const fileName = (extension) => `online-transactions-${localToday()}.${extension}`

// Both libraries are loaded only when someone exports.
export async function exportExcel(rows) {
  const { default: writeExcelFile } = await import('write-excel-file/browser')
  await writeExcelFile(workbookRows(rows), { sheet: 'Online transactions', columns: COLUMNS.map(({ width }) => ({ width })), stickyRowsCount: 1 }).toFile(fileName('xlsx'))
}

export async function exportPdf(rows, scope) {
  const [{ jsPDF }, { default: autoTable }] = await Promise.all([import('jspdf'), import('jspdf-autotable')])
  const doc = new jsPDF({ orientation: 'landscape', format: 'a4' })
  const totals = totalsOf(rows)
  doc.setFontSize(15).text('Online transactions (Razorpay)', 8, 13)
  doc.setFontSize(9).text(describeScope(scope), 8, 19)
  doc.text(`${totals.count} transactions, ${totals.paid} successful | Collected INR ${inr(totals.collected)} | Refunded INR ${inr(totals.refunded)} | Net INR ${inr(totals.net)}`, 8, 24)
  autoTable(doc, {
    startY: 28,
    margin: { left: 3, right: 3, bottom: 12 },
    head: [PDF_COLUMNS.map(({ title }) => title)],
    body: pdfRows(rows),
    styles: { fontSize: 6.5, cellPadding: 1.2, overflow: 'linebreak' },
    headStyles: { fillColor: [0, 106, 97] },
    columnStyles: Object.fromEntries(PDF_COLUMNS.map(({ pdf, money }, index) => [index, { cellWidth: pdf, halign: money ? 'right' : 'left' }])),
    didDrawPage: ({ pageNumber }) => doc.setFontSize(8).text(`Page ${pageNumber}`, 280, 205),
  })
  doc.save(fileName('pdf'))
}
