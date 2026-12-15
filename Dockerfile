# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates fontconfig fonts-noto-core \
       libharfbuzz-subset0 libpango-1.0-0 libpangoft2-1.0-0 openjdk-17-jre-headless python3-venv unzip \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    ETAX_RENDERER=weasyprint \
    ETAX_PYTHON=/opt/etax/venv/bin/python \
    ETAX_VERAPDF=/opt/verapdf/verapdf \
    ETAX_SCHEMA_DIR=/opt/etax/XMLSchemaV2/ETDA/data/standard \
    LANG=C.UTF-8

RUN python3 -m venv /opt/etax/venv \
    && /opt/etax/venv/bin/pip install --no-cache-dir \
       lxml==6.2.1 Pillow==13.0.0 pikepdf==10.18.4 PyMuPDF==1.28.2 weasyprint==70.0 \
    && /opt/etax/venv/bin/python -c 'import lxml.etree, PIL.ImageCms, pikepdf, pymupdf, weasyprint'

ADD --checksum=sha256:04415ef3f149526a3048b9889723e81320ddf013bd891bcc7f0f297f3eadcc23 https://software.verapdf.org/releases/1.30/verapdf-greenfield-1.30.4-installer.zip /tmp/verapdf.zip
ADD --checksum=sha256:dfe239b80ca249fc304436262679b4ff47cfe72e6137f7f07a5ceccd81d40c7e https://etax.rd.go.th/etax_staticpage/app/download/XMLSchemaV2.zip /tmp/XMLSchemaV2.zip
COPY ops/verapdf-install.xml /tmp/install.xml
RUN unzip -q /tmp/verapdf.zip -d /tmp/verapdf-installer \
    && java -jar /tmp/verapdf-installer/verapdf-greenfield-1.30.4/verapdf-izpack-installer-1.30.4.jar /tmp/install.xml \
    && unzip -q /tmp/XMLSchemaV2.zip -d /opt/etax \
    && test -r "$ETAX_SCHEMA_DIR/TaxInvoice_CrossIndustryInvoice_2p0.xsd" \
    && test -r "$ETAX_SCHEMA_DIR/TaxInvoice_Schematron_2p0.sch" \
    && "$ETAX_VERAPDF" --version \
    && rm -rf /tmp/verapdf-installer /tmp/verapdf.zip /tmp/install.xml /tmp/XMLSchemaV2.zip

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force \
    && install -d -o node -g node /app/state
COPY . .

USER node
CMD ["node", "bootstrap.js"]
