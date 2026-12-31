"""Exercise the pinned Provider HTTP routes with only an in-container model substitute."""

import asyncio
import hashlib
import socket
import sys
from contextlib import suppress
from uuid import uuid4
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread

class ModelStandIn(BaseHTTPRequestHandler):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if 'C011_DIAGNOSTIC_SYNTHETIC_BODY' in json.dumps(request.get('messages', [])):
            encoded = json.dumps({'error': {'message': 'sk-c011-synthetic-diagnostic-secret'}}).encode()
            self.send_response(400)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)
            return
        if self.path == '/v1/embeddings':
            content = request['input']
            if isinstance(content, str):
                content = [content]
            body = {
                'object': 'list', 'model': request['model'],
                'data': [
                    {'object': 'embedding', 'index': i, 'embedding': [1.0] + [0.0] * 31}
                    for i in range(len(content))
                ],
                'usage': {'prompt_tokens': 1, 'total_tokens': 1},
            }
        else:
            answer = 'Fixture abstract.'
            if '## Resource Addition' in json.dumps(request.get('messages', [])):
                answer = json.dumps({
                    'preferences': [{
                        'page_id': 700, 'user': 'owner-synthetic-c011', 'topic': 'fixture_citations',
                        'content': '- Prefers the [synthetic release note](viking://resources/delegate/workspaces/synthetic-c011/knowledge/asset-v1.md) for fixture citations.',
                    }],
                    'entities': [], 'events': [], 'delete_ids': [],
                })
            body = {
                'id': 'fixture', 'object': 'chat.completion', 'model': request['model'],
                'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': answer}, 'finish_reason': 'stop'}],
                'usage': {'prompt_tokens': 1, 'completion_tokens': 1, 'total_tokens': 2},
            }
        encoded = json.dumps(body).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def log_message(self, *_):
        pass

async def published_scope(client, headers):
    root = 'viking://resources/delegate/reps/synthetic/versions/demo'
    mkdir = await client.post('/api/v1/fs/mkdir', headers=headers, json={'uri': root})
    assert mkdir.status_code == 200, mkdir.text
    leaves = [f'{root}/knowledge/{name}.md' for name in 'abcdef']
    operations = [{'uri': uri, 'content': f'Approved synthetic schedule {idx}.',
                   'precondition': {'kind': 'create_if_absent'}} for idx, uri in enumerate(leaves)]
    for key in ('created', 'unchanged'):
        result = await client.post('/api/v1/content/batch-write', headers=headers, json={
            'root_uri': root, 'operations': operations, 'wait': True, 'timeout': 10,
        })
        assert result.status_code == 200, result.text
        assert sorted(result.json()['result'][key]) == leaves, result.text
    for allowed in ([leaves[-1]], leaves[1:]):
        response = await client.post('/api/v1/search/search', headers=headers, json={
            'target_uri': root + '/', 'query': 'schedule', 'limit': 1, 'score_threshold': 0.01,
            'filter': {'op': 'must', 'field': 'uri', 'conds': allowed},
        })
        assert response.status_code == 200, response.text
        uris = [item['uri'] for item in response.json()['result']['resources']]
        assert len(uris) == 1 and uris[0] in allowed, uris
    print('published batch and exact scope verified', flush=True)


async def probe(scratch, mode):
    with ThreadingHTTPServer(('127.0.0.1', 0), ModelStandIn) as stand_in:
        Thread(target=stand_in.serve_forever, daemon=True).start()
        api_base = f'http://127.0.0.1:{stand_in.server_port}/v1'
        common = {'provider': 'openai', 'api_key': 'synthetic-offline', 'api_base': api_base}
        config = scratch / 'ov.conf'
        config.write_text(json.dumps({
            'storage': {
                'workspace': str(scratch / 'data'),
                'vectordb': {'name': 'context', 'backend': 'local', 'project': 'default'},
                'agfs': {'backend': 'local'},
            },
            'embedding': {'dense': {**common, 'model': 'synthetic-embed', 'dimension': 32}},
            'vlm': {**common, 'model': 'synthetic-vlm'},
            'log': {'level': 'WARNING'},
            'server': {'host': '127.0.0.1', 'auth_mode': 'trusted', 'root_api_key': 'synthetic-c011-provider-key'},
        }))
        os.environ['OPENVIKING_CONFIG_FILE'] = str(config)
        import httpx
        import uvicorn
        from openviking.server.app import create_app
        from openviking.server.temp_upload_store import TempUploadStore

        response_blocked = asyncio.Event()
        release_response = asyncio.Event()
        original_consume = TempUploadStore.mark_consumed
        original_resolve = TempUploadStore.resolve_for_consume

        async def block_first_response(self, resolved, ctx):
            if mode == 'after-enqueue':
                os._exit(92)
            await original_consume(self, resolved, ctx)
            response_blocked.set()
            await release_response.wait()

        async def stop_before_enqueue(self, temp_file_id, ctx):
            if mode == 'before-enqueue':
                os._exit(91)
            return await original_resolve(self, temp_file_id, ctx)

        TempUploadStore.mark_consumed = block_first_response
        TempUploadStore.resolve_for_consume = stop_before_enqueue

        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            actual_port = sock.getsockname()[1]
            server = uvicorn.Server(uvicorn.Config(create_app(), log_level='error'))
            server_task = asyncio.create_task(server.serve(sockets=[sock]))
            try:
                async with asyncio.timeout(10):
                    while not server.started:
                        if server_task.done():
                            server_task.result()
                            raise RuntimeError('Provider server did not start')
                        await asyncio.sleep(.02)
                async with httpx.AsyncClient(base_url=f'http://127.0.0.1:{actual_port}', timeout=12) as client:
                    headers = {
                        'X-API-Key': 'synthetic-c011-provider-key',
                        'X-OpenViking-Account': 'delegate',
                        'X-OpenViking-User': 'owner-synthetic-c011',
                    }
                    if mode == 'published':
                        await published_scope(client, {**headers, 'X-OpenViking-User': 'rep-synthetic'})
                        return
                    if mode in {'verify-before', 'verify-after'}:
                        payload = json.loads((scratch / 'interrupted-index-dispatch.json').read_text())
                        endpoint = '/api/v1/delegate/knowledge-index'
                        response = await client.post(endpoint, headers=headers, json=payload)
                        assert response.status_code == 200, response.text
                        task_id = response.json()['result']['task_id']
                        for _ in range(100):
                            check = await client.get(f'{endpoint}/{payload["dispatch_id"]}', headers=headers)
                            receipt = check.json()['result']
                            assert receipt['task_id'] == task_id
                            if mode == 'verify-before' or receipt['status'] in {'completed', 'failed'}:
                                break
                            await asyncio.sleep(.1)
                        if mode == 'verify-before':
                            assert receipt['status'] == 'pending' and receipt['stage'] == 'dispatching'
                            assert not receipt['index_verified']
                        else:
                            assert receipt['index_verified'], receipt
                        print(json.dumps({'result': 'provider_dispatch_interruption_verified', 'mode': mode}), flush=True)
                        return

                    if mode == 'restart':
                        previous = json.loads((scratch / 'dispatch-receipts.json').read_text())
                        for kind, proof in [('index', 'index_verified'), ('memory', 'association_verified')]:
                            dispatch_id, expected_task_id = previous[kind]
                            response = await client.get(
                                f'/api/v1/delegate/knowledge-{kind}/{dispatch_id}', headers=headers,
                            )
                            assert response.status_code == 200, response.text
                            receipt = response.json()['result']
                            assert receipt['task_id'] == expected_task_id and receipt[proof], receipt
                        removed = await client.delete('/api/v1/fs', headers=headers, params={
                            'uri': receipt['target_uri'], 'recursive': 'true',
                        })
                        assert removed.status_code == 200, removed.status_code
                        missing_source = await client.post('/api/v1/delegate/knowledge-memory', headers=headers, json={
                            'dispatch_id': str(uuid4()), 'index_dispatch_id': previous['index'][0],
                            'reason': 'The source is absent and must not receive a new association.',
                        })
                        assert missing_source.status_code == 409, missing_source.text
                        print(json.dumps({'result': 'provider_dispatch_restart_verified'}), flush=True)
                        return

                    content = b'# Release note\n\nSynthetic project verification key C011-DISPATCH-V1.'
                    upload = await client.post('/api/v1/resources/temp_upload', headers=headers,
                                               data={'upload_mode': 'shared'},
                                               files={'file': ('fixture.md', content, 'text/markdown')})
                    assert upload.status_code == 200, upload.text
                    dispatch = str(uuid4())
                    uri = 'viking://resources/delegate/workspaces/synthetic-c011/knowledge/asset-v1.md'
                    payload = {
                        'dispatch_id': dispatch, 'temp_file_id': upload.json()['result']['temp_file_id'],
                        'content_sha256': hashlib.sha256(content).hexdigest(), 'target_uri': uri,
                    }
                    endpoint = '/api/v1/delegate/knowledge-index'
                    if mode in {'before-enqueue', 'after-enqueue'}:
                        (scratch / 'interrupted-index-dispatch.json').write_text(json.dumps(payload))
                        await client.post(endpoint, headers=headers, json=payload)
                        raise AssertionError('The process should stop at the requested dispatch boundary')
                    first = asyncio.create_task(client.post(endpoint, headers=headers, json=payload))
                    try:
                        async with asyncio.timeout(8):
                            await response_blocked.wait()
                        duplicate = await client.post(endpoint, headers=headers, json=payload)
                        assert duplicate.status_code == 200, duplicate.status_code
                        task_id = duplicate.json()['result']['task_id']
                    finally:
                        first.cancel()
                        release_response.set()
                        with suppress(asyncio.CancelledError):
                            await first
                    conflict = await client.post(endpoint, headers=headers,
                                                 json={**payload, 'content_sha256': '0' * 64})
                    assert conflict.status_code == 409, conflict.status_code
                    for _ in range(100):
                        check = await client.get(f'{endpoint}/{dispatch}', headers=headers)
                        receipt = check.json()['result']
                        if receipt['status'] in {'completed', 'failed'}:
                            break
                        await asyncio.sleep(.1)
                    assert receipt['task_id'] == task_id and receipt['index_verified'], receipt
                    assert receipt['target_uri'] == uri
                    assert receipt['content_sha256'] == hashlib.sha256(content).hexdigest()
                    index_tasks = await client.get('/api/v1/tasks', headers=headers, params={
                        'task_type': 'add_resource', 'resource_id': uri,
                    })
                    assert [item['task_id'] for item in index_tasks.json()['result']] == [task_id]
                    different_owner = {**headers, 'X-OpenViking-User': 'owner-other'}
                    hidden = await client.get(f'{endpoint}/{dispatch}', headers=different_owner)
                    assert hidden.status_code == 404, hidden.status_code
                    wrong_owner = await client.post(endpoint, headers=different_owner, json=payload)
                    assert wrong_owner.status_code == 403, wrong_owner.status_code
                    forbidden = await client.get(f'{endpoint}/{dispatch}')
                    assert forbidden.status_code in {401, 403}, forbidden.status_code
                    session_tasks = await client.get('/api/v1/tasks?task_type=session_commit', headers=headers)
                    assert session_tasks.json()['result'] == [], session_tasks.text
                    print(json.dumps({'result': 'index_dispatch_verified', 'receipt': receipt}), flush=True)
                    association = str(uuid4())
                    memory_body = {'dispatch_id': association, 'index_dispatch_id': dispatch,
                                   'reason': 'Use this synthetic release note for fixture citations.'}
                    memory_endpoint = '/api/v1/delegate/knowledge-memory'
                    no_grant = await client.post(memory_endpoint, headers=different_owner, json=memory_body)
                    assert no_grant.status_code == 404, no_grant.status_code
                    memory_result, memory_duplicate = await asyncio.gather(*(
                        client.post(memory_endpoint, headers=headers, json=memory_body) for _ in range(2)
                    ))
                    assert memory_result.status_code == memory_duplicate.status_code == 200, (
                        memory_result.status_code, memory_duplicate.status_code
                    )
                    memory_task_id = memory_result.json()['result']['task_id']
                    assert memory_task_id != task_id
                    assert memory_duplicate.json()['result']['task_id'] == memory_task_id
                    for _ in range(100):
                        check = await client.get(f'{memory_endpoint}/{association}', headers=headers)
                        memory_receipt = check.json()['result']
                        if memory_receipt['status'] in {'completed', 'failed'}:
                            break
                        await asyncio.sleep(.1)
                    assert memory_receipt['status'] == 'completed', memory_receipt
                    assert memory_receipt['archive_uri'], memory_receipt
                    assert memory_receipt['association_verified'], memory_receipt
                    preference = [p for p in (scratch / 'data').rglob('*.md') if 'preferences' in p.parts
                                  and 'synthetic release note' in p.read_text()]
                    assert len(preference) == 1, preference
                    assert uri in preference[0].read_text()

                    assert memory_receipt['target_uri'] == uri
                    archives = list((scratch / 'data').rglob('archive_001/messages.jsonl'))
                    assert len(archives) == 1, archives
                    archived_text = archives[0].read_text()
                    assert uri in archived_text and memory_body['reason'] in archived_text
                    print(json.dumps({'result': 'memory_dispatch_verified', 'receipt': memory_receipt}), flush=True)
                    if mode == 'diagnostics':
                        other_content = b'# Other workspace\n\nIsolated diagnostics fixture.'
                        other_headers = {**headers, 'X-OpenViking-User': 'owner-other'}
                        other_upload = await client.post('/api/v1/resources/temp_upload', headers=other_headers,
                                                         data={'upload_mode': 'shared'},
                                                         files={'file': ('other.md', other_content, 'text/markdown')})
                        other_dispatch = str(uuid4())
                        other_index = await client.post(endpoint, headers=other_headers, json={
                            'dispatch_id': other_dispatch, 'temp_file_id': other_upload.json()['result']['temp_file_id'],
                            'content_sha256': hashlib.sha256(other_content).hexdigest(),
                            'target_uri': 'viking://resources/delegate/workspaces/other/knowledge/asset-v1.md',
                        })
                        assert other_index.status_code == 200
                        async with asyncio.timeout(10):
                            while True:
                                other_receipt = await client.get(f'{endpoint}/{other_dispatch}', headers=other_headers)
                                if other_receipt.json()['result']['index_verified']:
                                    break
                                await asyncio.sleep(.1)
                        for enabled, memory_headers, indexed in [(True, headers, dispatch), (False, other_headers, other_dispatch)]:
                            failing_dispatch = str(uuid4())
                            response = await client.post(memory_endpoint, headers=memory_headers, json={
                                'dispatch_id': failing_dispatch, 'index_dispatch_id': indexed,
                                'reason': 'C011_DIAGNOSTIC_SYNTHETIC_BODY', 'detailed_logs': enabled,
                            })
                            assert response.status_code == 200, response.status_code
                            async with asyncio.timeout(10):
                                while True:
                                    failed_response = await client.get(f'{memory_endpoint}/{failing_dispatch}', headers=memory_headers)
                                    failed = failed_response.json()['result']
                                    if failed['status'] == 'failed':
                                        break
                                    await asyncio.sleep(.1)
                            assert failed['retry_safe']
                            assert bool(failed['diagnostic']) == enabled
                            assert 'sk-c011-synthetic-diagnostic-secret' not in failed_response.text
                            assert 'C011_DIAGNOSTIC_SYNTHETIC_BODY' not in failed_response.text
                        print(json.dumps({'result': 'provider_diagnostic_isolation_verified'}), flush=True)
                    (scratch / 'dispatch-receipts.json').write_text(json.dumps({
                        'index': [dispatch, task_id],
                        'memory': [association, memory_task_id],
                    }))


            finally:
                server.should_exit = True
                await server_task

if __name__ == '__main__':
    if len(sys.argv) > 1:
        run_mode = sys.argv[2] if len(sys.argv) == 3 else 'submit'
        asyncio.run(asyncio.wait_for(probe(Path(sys.argv[1]), run_mode), timeout=40))
    else:
        with TemporaryDirectory() as directory:
            asyncio.run(asyncio.wait_for(probe(Path(directory), 'submit'), timeout=40))
