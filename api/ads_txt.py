from http.server import BaseHTTPRequestHandler


ADS_TXT = b"google.com, pub-2404211463113597, DIRECT, f08c47fec0942fa0\n"


class handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(ADS_TXT)))
        self.send_header("Cache-Control", "public, max-age=300")
        self.end_headers()
        self.wfile.write(ADS_TXT)

    def do_HEAD(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(ADS_TXT)))
        self.send_header("Cache-Control", "public, max-age=300")
        self.end_headers()
