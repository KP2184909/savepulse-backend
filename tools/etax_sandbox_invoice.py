"""Export a numbered SavePulse invoice as a validated ETDA email attachment."""

import argparse
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
import json
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory
from xml.etree import ElementTree as ET

from etax_email import SELLER_CONFIG, compose_invoice_email
from etax_pdf import MAC_CHROME, create_pdfa, render_chrome_pdf, validate_pdfa


RSM = "urn:etda:uncefact:data:standard:TaxInvoice_CrossIndustryInvoice:2"
RAM = "urn:etda:uncefact:data:standard:TaxInvoice_ReusableAggregateBusinessInformationEntity:2"
ET.register_namespace("rsm", RSM)
ET.register_namespace("ram", RAM)
XML_FILENAME = "ETDA-invoice.xml"
UAT_SENDER = "savepulse.cloud@gmail.com"
UAT_BUYER = "piyathanin@gmail.com"
BANGKOK = timezone(timedelta(hours=7))
RENDERER = Path(__file__).resolve().parents[1] / "src" / "thaiTaxInvoiceDraft.js"


def ram(parent, name, value=None, **attributes):
    node = ET.SubElement(parent, f"{{{RAM}}}{name}", attributes)
    node.text = value
    return node


def money(satang):
    baht, remainder = divmod(satang, 100)
    return f"{baht}.{remainder:02d}"


def require_numbered_invoice(document, mode):
    number = document.get("invoiceNumber", "")
    source = document.get("sourceInvoiceId", "")
    expected_number = r"SP-TI-\d{6}-\d{6}" if mode == "live" else r"TEST-SP-TI-\d{6}-\d{6}"
    if (
        mode not in {"test", "live"} or document.get("paymentMode") != mode or document.get("status") != "issued"
        or document.get("issued") is not True or document.get("type") == "credit_note"
        or not re.fullmatch(expected_number, number)
        or not re.fullmatch(r"in_\w+", source)
        or document.get("evidence", {}).get("sourceInvoice") != source
    ):
        raise ValueError("expected a numbered invoice from the matching paid Stripe ledger")
    paid = date.fromisoformat(document["paymentDate"])
    issued = datetime.fromisoformat(document["issuedAt"].replace("Z", "+00:00"))
    if issued.tzinfo is None or issued.astimezone(BANGKOK).date() != paid or number.split("-")[-2] != paid.strftime("%Y%m"):
        raise ValueError("payment, issue date, and invoice number disagree")
    net, vat, total = (document.get(field) for field in ("netSatang", "vatSatang", "grossSatang"))
    if (
        document.get("currency") != "THB" or document.get("quantity") != 1
        or document.get("taxInclusive") is not True or document.get("vatPercent") != 7
        or any(type(amount) is not int or amount <= 0 for amount in (net, vat, total))
        or net + vat != total or (total * 7 + 53) // 107 != vat
    ):
        raise ValueError("expected a single domestic invoice with reconciled THB and VAT amounts")
    return issued.astimezone(BANGKOK).isoformat(timespec="seconds")


def trade_party(agreement, tag, name, address, postal, tax_id=None, branch=None, structured=None):
    if not name.strip() or not 1 <= len(address.strip()) <= 256 or not re.fullmatch(r"\d{5}", postal):
        raise ValueError("expected a complete Thai postal address")
    party = ram(agreement, tag)
    ram(party, "Name", name)
    tax = ram(party, "SpecifiedTaxRegistration")
    if tax_id:
        if not re.fullmatch(r"\d{13}", tax_id) or not re.fullmatch(r"\d{5}", branch or ""):
            raise ValueError("expected a 13-digit business tax ID and 5-digit branch")
        ram(tax, "ID", tax_id + branch, schemeID="TXID")
    else:
        ram(tax, "ID", "N/A", schemeID="OTHR")
    postal_address = ram(party, "PostalTradeAddress")
    ram(postal_address, "PostcodeCode", postal)
    ram(postal_address, "LineOne", address)
    if structured:
        ram(postal_address, "CityName", structured["districtCode"])
        ram(postal_address, "CitySubDivisionName", structured["subdistrictCode"])
    ram(postal_address, "CountryID", "TH")
    if structured:
        ram(postal_address, "CountrySubDivisionID", structured["provinceCode"])
        ram(postal_address, "BuildingNumber", structured["buildingNumber"])


def build_invoice_xml(document, mode="test"):
    issued = require_numbered_invoice(document, mode)
    net, vat, total = (money(document[key]) for key in ("netSatang", "vatSatang", "grossSatang"))
    seller, buyer = document["seller"], document["customer"]
    seller_address = seller.get("etdaAddress") or {}
    if not seller.get("taxId") or seller.get("country") != "TH" or buyer.get("country") != "TH" or buyer.get("serviceUseCountry") != "TH":
        raise ValueError("expected the registered seller and a domestic buyer")
    if not all(seller_address.get(key) for key in ("postalCode", "districtCode", "subdistrictCode", "provinceCode", "buildingNumber", "lineOne")):
        raise ValueError("ETDA requires a structured postal address for the Thai seller")

    root = ET.Element(f"{{{RSM}}}TaxInvoice_CrossIndustryInvoice")
    context = ET.SubElement(root, f"{{{RSM}}}ExchangedDocumentContext")
    guidelines = ram(context, "GuidelineSpecifiedDocumentContextParameter")
    ram(guidelines, "ID", "ER3-2560", schemeAgencyID="ETDA", schemeVersionID="v2.0")
    header = ET.SubElement(root, f"{{{RSM}}}ExchangedDocument")
    ram(header, "ID", document["invoiceNumber"])
    ram(header, "Name", "ใบกำกับภาษี")
    ram(header, "TypeCode", "388")
    ram(header, "IssueDateTime", issued)
    ram(header, "CreationDateTime", issued)
    if mode == "test":
        note = ram(header, "IncludedNote")
        ram(note, "Subject", "UAT")
        ram(note, "Content", "TEST ONLY - เอกสารสำหรับทดสอบ ไม่มีการชำระเงินจริง")

    trade = ET.SubElement(root, f"{{{RSM}}}SupplyChainTradeTransaction")
    agreement = ram(trade, "ApplicableHeaderTradeAgreement")
    trade_party(agreement, "SellerTradeParty", seller["legalNameTh"], seller_address["lineOne"],
                seller_address["postalCode"], seller["taxId"], seller["branchCode"], seller_address)
    trade_party(agreement, "BuyerTradeParty", buyer["name"], buyer["address"], buyer["postalCode"],
                buyer.get("taxId"), buyer.get("branchCode"))
    ram(trade, "ApplicableHeaderTradeDelivery")
    settlement = ram(trade, "ApplicableHeaderTradeSettlement")
    ram(settlement, "InvoiceCurrencyCode", "THB", listID="ISO 4217 3A")
    tax = ram(settlement, "ApplicableTradeTax")
    ram(tax, "TypeCode", "VAT")
    ram(tax, "CalculatedRate", "7")
    ram(tax, "BasisAmount", net)
    ram(tax, "CalculatedAmount", vat)
    sums = ram(settlement, "SpecifiedTradeSettlementHeaderMonetarySummation")
    ram(sums, "LineTotalAmount", net)
    ram(sums, "TaxBasisTotalAmount", net)
    ram(sums, "TaxTotalAmount", vat)
    ram(sums, "GrandTotalAmount", total)

    line = ram(trade, "IncludedSupplyChainTradeLineItem")
    ram(ram(line, "AssociatedDocumentLineDocument"), "LineID", "1")
    ram(ram(line, "SpecifiedTradeProduct"), "Name", document["serviceDescription"])
    price = ram(ram(line, "SpecifiedLineTradeAgreement"), "GrossPriceProductTradePrice")
    ram(price, "ChargeAmount", net)
    ram(ram(line, "SpecifiedLineTradeDelivery"), "BilledQuantity", "1", unitCode="XCS")
    line_sums = ram(ram(line, "SpecifiedLineTradeSettlement"), "SpecifiedTradeSettlementLineMonetarySummation")
    ram(line_sums, "NetLineTotalAmount", net)
    ram(line_sums, "NetIncludingTaxesLineTotalAmount", total)
    return ET.tostring(root, encoding="UTF-8", xml_declaration=True)


def invoice_xmp():
    properties = "".join(
        f'<rdf:li rdf:parseType="Resource"><pdfaProperty:name>{name}</pdfaProperty:name>'
        '<pdfaProperty:valueType>Text</pdfaProperty:valueType><pdfaProperty:category>external</pdfaProperty:category>'
        f'<pdfaProperty:description>{description}</pdfaProperty:description></rdf:li>'
        for name, description in (
            ("DocumentFileName", "Name of the embedded XML invoice file"),
            ("DocumentType", "Type of the document"),
            ("Version", "Version of the ETDA XML data"),
        )
    )
    namespace = "urn:etda:uncefact:data:standard:Invoice_CrossIndustryInvoice:2#"
    return f"""<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/">
<dc:format>application/pdf</dc:format><pdfaid:part>3</pdfaid:part><pdfaid:conformance>U</pdfaid:conformance>
</rdf:Description>
<rdf:Description rdf:about="" xmlns:pdfaExtension="http://www.aiim.org/pdfa/ns/extension/"
 xmlns:pdfaSchema="http://www.aiim.org/pdfa/ns/schema#" xmlns:pdfaProperty="http://www.aiim.org/pdfa/ns/property#">
<pdfaExtension:schemas><rdf:Bag><rdf:li rdf:parseType="Resource">
<pdfaSchema:schema>Electronic Tax Invoice PDFA Extension Schema</pdfaSchema:schema>
<pdfaSchema:namespaceURI>{namespace}</pdfaSchema:namespaceURI><pdfaSchema:prefix>rsm</pdfaSchema:prefix>
<pdfaSchema:property><rdf:Seq>{properties}</rdf:Seq></pdfaSchema:property>
</rdf:li></rdf:Bag></pdfaExtension:schemas></rdf:Description>
<rdf:Description rdf:about="" xmlns:rsm="{namespace}">
<rsm:DocumentFileName>{XML_FILENAME}</rsm:DocumentFileName><rsm:DocumentType>Tax Invoice</rsm:DocumentType>
<rsm:Version>2.0</rsm:Version></rdf:Description>
</rdf:RDF></x:xmpmeta>
<?xpacket end="w"?>
""".encode("utf-8")


def validate_etda_xml(xml, schema_dir):
    from lxml import etree, isoschematron

    document = etree.fromstring(xml)
    schema = etree.XMLSchema(etree.parse(str(schema_dir / "TaxInvoice_CrossIndustryInvoice_2p0.xsd")))
    rules = isoschematron.Schematron(
        etree.parse(str(schema_dir / "TaxInvoice_Schematron_2p0.sch")),
        error_finder=isoschematron.Schematron.ASSERTS_AND_REPORTS,
    )
    for validator in (schema, rules):
        if not validator.validate(document):
            raise ValueError(f"ETDA XML failed validation: {validator.error_log.last_error.message[:320]}")


def main():
    import pymupdf

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ledger_document", type=Path, help="Issued document JSON retrieved from the sandbox ledger")
    parser.add_argument("output_dir", type=Path)
    parser.add_argument("--mode", choices=("test", "live"), default="test")
    parser.add_argument("--schema-dir", required=True, type=Path, help="ETDA/data/standard in the official XMLSchemaV2 download")
    parser.add_argument("--renderer", choices=("chrome", "weasyprint"), default="chrome")
    parser.add_argument("--chrome", default=shutil.which("chromium") or shutil.which("google-chrome") or MAC_CHROME)
    parser.add_argument("--verapdf", default=shutil.which("verapdf"))
    args = parser.parse_args()
    if not args.verapdf:
        parser.error("provide --verapdf or add veraPDF to PATH")

    try:
        source = args.ledger_document.read_bytes()
        document = json.loads(source)
        buyer = document.pop("recipient", UAT_BUYER if args.mode == "test" else None)
        if args.mode == "test" and buyer != UAT_BUYER:
            raise ValueError("use the approved ETDA UAT recipient")
        registered = json.loads(SELLER_CONFIG.read_text(encoding="utf-8"))
        seller = document["seller"]
        if any(seller[key] != registered[key] for key in ("legalNameTh", "taxId", "branchCode", "addressTh")):
            raise ValueError("the issued seller does not match the registered ETDA sender")
        seller["etdaAddress"] = registered["etdaAddress"]
        xml = build_invoice_xml(document, args.mode)
        validate_etda_xml(xml, args.schema_dir)
        number = document["invoiceNumber"]
        with TemporaryDirectory(prefix="savepulse-etax-render-") as folder:
            work = Path(folder)
            html, raw_pdf, invoice = (work / file for file in ("invoice.html", "rendered.pdf", f"{number}.pdf"))
            js = "const d=JSON.parse(require('node:fs').readFileSync(0)); process.stdout.write(require(process.argv[1]).renderTaxDocument(d, {liveIssuanceApproved: process.argv[2] === 'live'}));"
            with html.open("wb") as output:
                subprocess.run(["node", "-e", js, str(RENDERER), args.mode], input=source, stdout=output, check=True, timeout=30)
            use_chrome = args.renderer == "chrome"
            if use_chrome:
                render_chrome_pdf(args.chrome, html, raw_pdf)
            else:
                from weasyprint import CSS, HTML
                from weasyprint.urls import URLFetcher

                # The template is self-contained, with all invoice data escaped.
                # A filename also supplies a base URL, so forbid external and local fetches explicitly.
                fetcher = URLFetcher(allowed_protocols=(), fail_on_errors=True)
                print_style = CSS(string="""
                    @page { size: A4; margin: 12mm; }
                    body { margin: 0 auto !important; padding: 0 !important;
                           font-family: "Noto Sans Thai", sans-serif !important; }
                    p { margin: .7em 0; overflow-wrap: anywhere; }
                    tr { break-inside: avoid; }
                """, url_fetcher=fetcher)
                HTML(filename=html, url_fetcher=fetcher).write_pdf(raw_pdf, stylesheets=[print_style])
            create_pdfa(raw_pdf, invoice, invoice_xmp(), (XML_FILENAME, xml), normalize_chrome_unicode=use_chrome)
            validate_pdfa(args.verapdf, invoice, "3u")
            pdf_bytes = invoice.read_bytes()
            with pymupdf.open(stream=pdf_bytes, filetype="pdf") as pdf:
                printed = "\n".join(page.get_text() for page in pdf)
            with pymupdf.open(raw_pdf) as raw:
                if "\n".join(page.get_text() for page in raw) != printed:
                    raise ValueError("PDF/A normalization changed the extracted invoice text")
            email = compose_invoice_email("uat" if args.mode == "test" else "live", printed, pdf_bytes, UAT_SENDER, buyer)
            args.output_dir.mkdir(parents=True, exist_ok=True)
            pdf_path = args.output_dir / invoice.name
            email_path = pdf_path.with_suffix(".eml")
            if pdf_path.exists() or email_path.exists():
                raise ValueError("choose an output directory without a prior copy")
            with pdf_path.open("xb") as target:
                target.write(pdf_bytes)
            with email_path.open("xb") as target:
                target.write(email.as_bytes())
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        parser.error(str(error))
    print(f"Validated PDF/A-3u and prepared email for {number}")


if __name__ == "__main__":
    main()
