/**
 * Page requests to a PHP project's own web server inside a sandbox run: the client that runs beside the server, the
 * shell command that starts both, and the parser of the answers the client reports on fd 3.
 */
import type { LabHttpResponse } from "../protocol/lab.js";

/** The largest body of one page answer that comes back. */
export const HTTP_BODY_LIMIT = 200_000;

/**
 * Runs beside the web server inside the container: waits until it answers, requests the pages of
 * `.requests.json` in order (cookies carry over, so a login or a session holds), and reports the
 * answers on fd 3. Nothing leaves the container: the server listens on its own loopback only.
 */
export const PHP_HTTP_CLIENT = String.raw`<?php
$requests = json_decode(file_get_contents('.requests.json'), true);
for ($i = 0; $i < 100; $i++) {
    $s = @fsockopen('127.0.0.1', 8080, $no, $err, 0.1);
    if ($s) { fclose($s); break; }
    usleep(50000);
}
$cookies = [];
$out = [];
foreach ($requests as $r) {
    $headers = ['Connection: close'];
    if ($cookies) $headers[] = 'Cookie: ' . implode('; ', array_map(fn ($k, $v) => "$k=$v", array_keys($cookies), $cookies));
    $opts = ['method' => $r['method'], 'ignore_errors' => true, 'follow_location' => 0, 'timeout' => 10];
    if ($r['method'] === 'POST') {
        $headers[] = 'Content-Type: application/x-www-form-urlencoded';
        $opts['content'] = http_build_query($r['form'] ?? []);
    }
    $opts['header'] = implode("\r\n", $headers);
    $body = @file_get_contents('http://127.0.0.1:8080' . $r['path'], false, stream_context_create(['http' => $opts]));
    $head = function_exists('http_get_last_response_headers') ? (http_get_last_response_headers() ?? []) : ($http_response_header ?? []);
    $status = 0; $type = ''; $location = '';
    foreach ($head as $line) {
        if (preg_match('#^HTTP/\S+\s+(\d{3})#', $line, $m)) { $status = (int) $m[1]; $type = ''; $location = ''; continue; }
        [$name, $value] = array_pad(explode(':', $line, 2), 2, '');
        $name = strtolower(trim($name));
        $value = trim($value);
        if ($name === 'content-type') $type = $value;
        elseif ($name === 'location') $location = $value;
        elseif ($name === 'set-cookie') {
            [$pair] = explode(';', $value, 2);
            [$k, $v] = array_pad(explode('=', $pair, 2), 2, '');
            $cookies[trim($k)] = trim($v);
        }
    }
    $body = $body === false ? '' : $body;
    if (strlen($body) > ${HTTP_BODY_LIMIT}) $body = substr($body, 0, ${HTTP_BODY_LIMIT}) . "\n… output truncated";
    $out[] = ['method' => $r['method'], 'path' => $r['path'], 'status' => $status, 'contentType' => $type, 'location' => $location, 'body' => $body];
}
file_put_contents('php://fd/3', json_encode($out, JSON_INVALID_UTF8_SUBSTITUTE | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
`;

/** The command of a page-request run: the server in the background, the client, then the server's log (without its connection lines) as standard error. */
export const httpCommand = (server: string) =>
  `${server} > .server 2>&1 & srv=$!; php .client.php; c=$?; kill $srv 2>/dev/null; grep -v -E '(Accepted|Closing|Development Server .* started)$' .server >&2; exit $c`;

/** The page answers a run reported, or none when the report is missing or not what the client writes. */
export function parseHttpReport(report: Buffer | undefined): LabHttpResponse[] {
  try {
    const list = JSON.parse(report?.toString("utf8") || "[]") as unknown;
    if (!Array.isArray(list)) return [];
    return list.map((r: Record<string, unknown>) => ({
      method: String(r.method ?? ""),
      path: String(r.path ?? ""),
      status: Number(r.status) || 0,
      contentType: String(r.contentType ?? ""),
      location: String(r.location ?? ""),
      body: String(r.body ?? ""),
    }));
  } catch {
    return [];
  }
}
