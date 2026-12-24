import { Cell, Row, Table } from '../../../components/workspace/DataTable'
import Panel from '../../../components/workspace/Panel'
import { rupees } from '../../insurance/claimLogic'

// Verified collections split by branch or by payment method.
export default function Breakdown({ title, heading, rows }) {
  return (
    <Panel title={title} bodyClassName="p-0!">
      <Table headings={[heading, 'Payments', 'Collected', 'Refunded', 'Net']} minWidth={420} empty={rows.length === 0 && 'No successful payments in this selection.'}>
        {rows.map((row) => (
          <Row key={row.key}>
            <Cell className="font-medium">{row.name}</Cell>
            <Cell>{row.count}</Cell>
            <Cell className="whitespace-nowrap">{rupees(row.collected)}</Cell>
            <Cell className="whitespace-nowrap">{rupees(row.refunded)}</Cell>
            <Cell className="font-semibold whitespace-nowrap">{rupees(row.net)}</Cell>
          </Row>
        ))}
      </Table>
    </Panel>
  )
}
