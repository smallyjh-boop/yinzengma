import * as http from 'node:http';
const s = http.createServer((req,res)=>{
  if (req.url === '/api/data') {
    res.writeHead(200,{'content-type':'application/json','access-control-allow-origin':'*'});
    res.end(JSON.stringify({code:0,data:{price:3980,stock:7,title:'CDP Item'}}));
    return;
  }
  res.writeHead(200,{'content-type':'text/html; charset=utf-8'});
  res.end(`<!doctype html><html><head><title>t</title></head><body>
<h1 id="title">CDP Rendered</h1><div class="price">1180</div>
<script>
fetch('/api/data').then(r=>r.json()).then(j=>{
  const d=document.createElement('div'); d.id='xhr-price'; d.textContent=j.data.price; document.body.appendChild(d);
});
</script></body></html>`);
});
s.listen(0,'127.0.0.1',()=>{ const a=s.address(); console.log('PORT='+a.port); });
