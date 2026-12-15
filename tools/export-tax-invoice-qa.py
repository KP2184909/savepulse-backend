"""Generate and validate a SavePulse TEST invoice on a local workstation."""

import argparse
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory

from etax_pdf import MAC_CHROME, create_pdfa, render_chrome_pdf, validate_pdfa


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chrome", default=shutil.which("google-chrome") or shutil.which("chromium") or MAC_CHROME)
    parser.add_argument("--verapdf", default=shutil.which("verapdf"), help="Path to the veraPDF CLI")
    parser.add_argument("output", type=Path, help="Path for the new TEST PDF")
    args = parser.parse_args()
    if not args.verapdf:
        parser.error("provide --verapdf or add veraPDF to PATH")
    if args.output.exists():
        parser.error("choose an output path that does not exist")

    generator = Path(__file__).with_name("tax-invoice-qa-html.js")
    with TemporaryDirectory(prefix="savepulse-tax-qa-") as folder:
        work = Path(folder)
        html, raw_pdf, pdf = (work / name for name in ("invoice.html", "chrome.pdf", "invoice.pdf"))
        with html.open("wb") as writer:
            subprocess.run(["node", str(generator)], stdout=writer, check=True, timeout=30)
        try:
            render_chrome_pdf(args.chrome, html, raw_pdf)
            create_pdfa(raw_pdf, pdf)
            validate_pdfa(args.verapdf, pdf)
        except ValueError as error:
            parser.error(str(error))
        with args.output.open("xb") as target, pdf.open("rb") as source:
            shutil.copyfileobj(source, target)
        print(f"PDF/A-3b validated by veraPDF ({pdf.stat().st_size} bytes): {args.output}")


if __name__ == "__main__":
    main()
