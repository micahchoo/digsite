// Holds a page that is loaded on demand. While its script is on the way the
// shell stays up; when the script cannot be had (the site was updated and
// the old file is gone, or the network failed) it says so and offers the
// one thing that helps.
import { Component, type ReactNode, Suspense } from 'react';

type Props = { children: ReactNode };

export class PageBoundary extends Component<Props, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    if (this.state.failed) {
      return (
        <div className="page" role="alert" data-testid="page-failed">
          <p>
            This page did not load. The site may have been updated since you
            opened it.
          </p>
          <button type="button" onClick={() => window.location.reload()}>
            Reload
          </button>
        </div>
      );
    }
    return (
      <Suspense fallback={<div className="page">loading…</div>}>
        {this.props.children}
      </Suspense>
    );
  }
}
