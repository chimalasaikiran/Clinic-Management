import { Cell, Row, Table } from '../../../components/workspace/DataTable'
import Panel from '../../../components/workspace/Panel'
import { rupees } from '../claimLogic'

const HEADINGS = ['Claims', 'Draft', 'Pending', 'Approved', 'Rejected', 'Settled', 'Requested', 'Outstanding requested', 'Outstanding approved']

export default function ReportTable({ title, rowLabel, rows }) {
  return (
    <Panel title={title} bodyClassName="p-0!">
      <Table headings={[rowLabel, ...HEADINGS]} minWidth={1000} empty={rows.length === 0 && 'No claims for these filters.'}>
        {rows.map(({ id, name, counts, amounts }) => (
          <Row key={id ?? 'none'}>
            <Cell className="font-semibold">{name}</Cell>
            {[counts.total, counts.draft, counts.underReview, counts.approved, counts.rejected, counts.settled].map((value, index) => <Cell key={HEADINGS[index]}>{value}</Cell>)}
            {[amounts.requested, amounts.outstandingRequested, amounts.outstandingApproved].map((value, index) => <Cell key={HEADINGS[index + 6]} className="whitespace-nowrap">{rupees(value)}</Cell>)}
          </Row>
        ))}
      </Table>
    </Panel>
  )
}
