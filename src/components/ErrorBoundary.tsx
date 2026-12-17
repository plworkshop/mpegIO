// Last line of defence: if rendering throws, show a calm screen instead of a blank window,
// save a (scrubbed, local) report and let the user reload.

import { Component, type ErrorInfo, type ReactNode } from "react";

import { reportUiError } from "../lib/crash";
import "./ErrorBoundary.css";

interface State {
  error: Error | null;
  copied: boolean;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null, copied: false };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    reportUiError(error, info.componentStack ?? undefined);
  }

  private copy = () => {
    const { error } = this.state;
    if (!error) return;
    navigator.clipboard
      .writeText(`mpegIO interface error\n${error.name}: ${error.message}`)
      .then(() => this.setState({ copied: true }))
      .catch(() => {});
  };

  render() {
    const { error, copied } = this.state;
    if (!error) return this.props.children;
    return (
      <main className="crash-screen" role="alert">
        <div className="crash-card">
          <span className="crash-mark" aria-hidden>
            !
          </span>
          <h1>Something went wrong</h1>
          <p>
            mpegIO hit an unexpected error. Your files are untouched. A short report was saved on this
            computer — without file names or paths.
          </p>
          <code>{`${error.name}: ${error.message}`}</code>
          <div className="crash-actions">
            <button className="primary-button" onClick={() => location.reload()}>
              Reload mpegIO
            </button>
            <button className="chip" onClick={this.copy}>
              {copied ? "Copied" : "Copy error"}
            </button>
          </div>
        </div>
      </main>
    );
  }
}
