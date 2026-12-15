import unittest
from xml.etree import ElementTree as ET

from etax_sandbox_invoice import build_invoice_xml


NS = {
    "rsm": "urn:etda:uncefact:data:standard:TaxInvoice_CrossIndustryInvoice:2",
    "ram": "urn:etda:uncefact:data:standard:TaxInvoice_ReusableAggregateBusinessInformationEntity:2",
}


class SandboxInvoiceXmlTest(unittest.TestCase):
    def setUp(self):
        self.document = {
            "status": "issued", "issued": True, "paymentMode": "test",
            "sourceInvoiceId": "in_paid_sandbox",
            "invoiceNumber": "TEST-SP-TI-202612-000007", "paymentDate": "2026-12-10",
            "issuedAt": "2026-12-10T09:11:00Z", "quantity": 1, "currency": "THB",
            "vatPercent": 7, "taxInclusive": True, "grossSatang": 131496,
            "netSatang": 122893, "vatSatang": 8603, "sourceGrossUsdCents": 3900,
            "serviceDescription": "SavePulse Plus & reports",
            "seller": {"legalNameTh": "Test Seller", "taxId": "0123456789012",
                       "branchCode": "00000", "addressTh": "5 Test Road 11130", "country": "TH",
                       "etdaAddress": {"buildingNumber": "5", "lineOne": "Test Road",
                                       "districtCode": "1202", "subdistrictCode": "120202",
                                       "provinceCode": "12", "postalCode": "11130"}},
            "customer": {"name": "Test Buyer", "address": "99 Test Road, Bangkok",
                         "postalCode": "10500", "country": "TH", "serviceUseCountry": "TH"},
            "evidence": {"sourceInvoice": "in_paid_sandbox"},
        }

    def test_uses_the_same_number_buyer_service_and_amounts_as_the_issued_document(self):
        root = ET.fromstring(build_invoice_xml(self.document))
        for path, expected in {
            "rsm:ExchangedDocument/ram:ID": "TEST-SP-TI-202612-000007",
            "rsm:ExchangedDocument/ram:IssueDateTime": "2026-12-10T16:11:00+07:00",
            ".//ram:BuyerTradeParty/ram:SpecifiedTaxRegistration/ram:ID": "N/A",
            ".//ram:SellerTradeParty/ram:PostalTradeAddress/ram:BuildingNumber": "5",
            ".//ram:SellerTradeParty/ram:PostalTradeAddress/ram:CitySubDivisionName": "120202",
            ".//ram:CalculatedAmount": "86.03",
            ".//ram:GrandTotalAmount": "1314.96",
            ".//ram:SpecifiedTradeProduct/ram:Name": "SavePulse Plus & reports",
        }.items():
            self.assertEqual(root.findtext(path, namespaces=NS), expected)
        buyer_id = root.find(".//ram:BuyerTradeParty/ram:SpecifiedTaxRegistration/ram:ID", NS)
        self.assertEqual(buyer_id.attrib["schemeID"], "OTHR")

    def test_refuses_live_drafts_unbound_documents_and_totals_that_do_not_add_up(self):
        for change in (
            {"paymentMode": "live"}, {"issued": False}, {"type": "credit_note"},
            {"evidence": {"sourceInvoice": "in_different"}},
            {"grossSatang": 131495}, {"invoiceNumber": "TEST-SP-TI-202611-000007"},
            {"seller": {**self.document["seller"], "etdaAddress": {}}},
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                build_invoice_xml({**self.document, **change})
