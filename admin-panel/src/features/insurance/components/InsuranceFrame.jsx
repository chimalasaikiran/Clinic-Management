import Breadcrumb from '../../../components/workspace/Breadcrumb'
import PageIntro from '../../../components/workspace/PageIntro'
import WorkspacePage from '../../../components/workspace/WorkspacePage'

// Page frame for the insurance screens inside the workspace.
export default function InsuranceFrame({ crumbs, title, description, actions, children }) {
  return (
    <WorkspacePage>
      <Breadcrumb items={crumbs} />
      <PageIntro title={title} description={description} actions={actions} />
      {children}
    </WorkspacePage>
  )
}
