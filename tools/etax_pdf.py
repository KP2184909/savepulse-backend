"""Local PDF/A-3b validation shared by the e-Tax operator tools."""

import re
import subprocess
from xml.etree import ElementTree


MAX_PDF_SIZE = 2_000_000
MAC_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"


def render_chrome_pdf(chrome, html, raw_pdf):
    result = subprocess.run([
        chrome, "--headless", "--disable-background-networking",
        f"--user-data-dir={raw_pdf.parent / 'chrome-profile'}", "--no-pdf-header-footer",
        f"--print-to-pdf={raw_pdf}", html.as_uri(),
    ], capture_output=True, timeout=60, check=False)
    if result.returncode or not raw_pdf.is_file():
        raise ValueError("Chrome could not print the invoice PDF")


def preserve_chrome_cluster_text(pdf):
    import pikepdf

    for page in pdf.pages:
        for _, font in page.Resources.get("/Font", {}).items():
            if font.Subtype != pikepdf.Name.Type3 or "/ToUnicode" not in font:
                continue
            cmap = font.ToUnicode
            original = cmap.read_bytes()
            # Chrome supplies ActualText for shaped Thai clusters but maps their
            # component glyphs to U+0000. PDF/A-3u forbids that mapping.
            updated = re.sub(rb"(?m)^(<[0-9a-fA-F]{2,4}>[ \t]+)<0000>([ \t]*)$",
                             rb"\g<1><2060>\2", original)
            if updated != original:
                page.contents_coalesce()
                if b"/ActualText" not in page.Contents.read_bytes():
                    raise ValueError("cannot normalize a font without Chrome ActualText")
                cmap.write(updated)


def create_pdfa(raw_pdf, output, xmp=None, xml_attachment=None, normalize_chrome_unicode=False):
    import pikepdf
    from PIL import ImageCms

    with pikepdf.Pdf.open(raw_pdf) as pdf:
        if normalize_chrome_unicode:
            preserve_chrome_cluster_text(pdf)
        profile = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
        icc = pdf.make_stream(profile)
        icc.N = 3
        pdf.Root.OutputIntents = pikepdf.Array([
            pikepdf.Dictionary(Type=pikepdf.Name.OutputIntent, S=pikepdf.Name.GTS_PDFA1,
                               OutputConditionIdentifier="sRGB", DestOutputProfile=icc)
        ])
        if "/Info" in pdf.trailer:
            del pdf.trailer["/Info"]
        if "/Metadata" in pdf.Root:
            del pdf.Root.Metadata
        if xmp is None:
            with pdf.open_metadata(set_pikepdf_as_editor=False, update_docinfo=False) as metadata:
                metadata["dc:title"] = "SavePulse TEST invoice"
                metadata["pdfaid:part"] = "3"
                metadata["pdfaid:conformance"] = "B"
        else:
            metadata = pdf.make_stream(xmp)
            metadata.Type = pikepdf.Name.Metadata
            metadata.Subtype = pikepdf.Name.XML
            pdf.Root.Metadata = metadata
        if xml_attachment is not None:
            name, contents = xml_attachment
            spec = pikepdf.AttachedFileSpec(
                pdf, contents, filename=name, description="Tax Invoice XML Data",
                mime_type="text/xml", relationship=pikepdf.Name.Alternative,
            )
            pdf.attachments[name] = spec
            pdf.Root.AF = pikepdf.Array([spec.obj])
        pdf.save(output, min_version="1.7", deterministic_id=True)


def validate_pdfa(verapdf, pdf, flavour="3b"):
    if not 0 < pdf.stat().st_size <= MAX_PDF_SIZE:
        raise ValueError("PDF is empty or exceeds the SavePulse 2 MB limit")
    result = subprocess.run(
        [verapdf, "--flavour", flavour, "--format", "xml", str(pdf)],
        capture_output=True, timeout=90, check=False,
    )
    try:
        report = ElementTree.fromstring(result.stdout).find(".//validationReport")
    except ElementTree.ParseError:
        report = None
    if result.returncode or report is None or report.get("isCompliant") != "true":
        rule = report.find(".//rule[@status='failed']") if report is not None else None
        detail = report.get("statement") if report is not None else None
        if rule is not None:
            detail = rule.findtext("description") or detail
        fallback = result.stderr.decode(errors="replace").strip()[:400]
        raise ValueError(f"veraPDF did not validate PDF/A-{flavour}: {detail or fallback}")
