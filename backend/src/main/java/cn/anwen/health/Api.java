package cn.anwen.health;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.servlet.*;
import jakarta.servlet.http.*;
import java.io.*;
import java.util.*;
import java.util.concurrent.Semaphore;
import org.springframework.http.*;
import org.springframework.stereotype.Component;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.filter.OncePerRequestFilter;
import org.springframework.web.multipart.*;
import static cn.anwen.health.Fields.*;
import static cn.anwen.health.Failure.*;

@RestController
@RequestMapping("/v1")
class Api {
    private final Sessions sessions;
    private final Accounts accounts;
    private final Archives archives;
    private final Originals files;
    private final Payments payments;
    private final OcrQueue queue;
    private final ObjectMapper json;

    Api(Sessions sessions, Accounts accounts, Archives archives, Originals files, Payments payments,
            OcrQueue queue, ObjectMapper json) {
        this.sessions=sessions;
        this.accounts=accounts;
        this.archives=archives;
        this.files=files;
        this.payments=payments;
        this.queue=queue;
        this.json=json;
    }

    private static byte[] read(HttpServletRequest request,int max) throws IOException {
        byte[] bytes = request.getInputStream().readNBytes(max+1);
        check(bytes.length <= max,413,"请求过大。");
        return bytes;
    }

    private ObjectNode body(HttpServletRequest request,int max) throws IOException {
        check(request.getContentType()!=null && request.getContentType().split(";")[0].equalsIgnoreCase("application/json"),
                415,"仅接受 JSON。");
        try {
            var data = json.readerFor(ObjectNode.class).with(com.fasterxml.jackson.databind.DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                    .<ObjectNode>readValue(read(request,max));
            require(data != null);
            return data;
        } catch (com.fasterxml.jackson.core.JsonProcessingException e) { throw new Failure(400,"无效的 JSON。"); }
    }

    @PostMapping("/login")
    ObjectNode login(HttpServletRequest request) throws IOException { return sessions.login(body(request,1024)); }

    @GetMapping("/account")
    ObjectNode account(@RequestAttribute("identity") Sessions.Identity user) {
        return accounts.info(user.owner()).put("storageBytes",accounts.usage(user.owner()));
    }

    @GetMapping("/archive")
    ObjectNode archive(@RequestAttribute("identity") Sessions.Identity user,
            @RequestHeader(name="X-Anwen-Revision", defaultValue="") String revision) {
        return archives.snapshot(user.owner(),revision);
    }

    @PostMapping("/archive")
    ObjectNode change(@RequestAttribute("identity") Sessions.Identity user,HttpServletRequest request) throws IOException {
        return archives.change(user.owner(),body(request,4*1024*1024));
    }

    @PostMapping(value="/upload", consumes=MediaType.MULTIPART_FORM_DATA_VALUE)
    @ResponseStatus(HttpStatus.CREATED)
    Originals.Ticket upload(@RequestAttribute("identity") Sessions.Identity user,
            MultipartHttpServletRequest request) throws Exception {
        MultipartFile file = request.getFile("file");
        require(file != null && request.getParts().size()==1);
        return files.stage(user.owner(),file.getBytes());
    }

    @GetMapping("/original/{doc:d[1-9][0-9]*}")
    void original(@RequestAttribute("identity") Sessions.Identity user,@PathVariable String doc,
                  HttpServletResponse response) throws IOException {
        var file = files.read(user.owner(),doc);
        response.setContentType(switch (file.ext()) {
            case "pdf" -> "application/pdf";
            case "jpg" -> "image/jpeg";
            default -> "image/png";
        });
        response.setContentLength(file.bytes().length);
        response.setHeader("Content-Disposition","attachment; filename=\"original."+file.ext()+"\"");
        response.getOutputStream().write(file.bytes());
    }

    @PostMapping("/ocr/{doc:d[1-9][0-9]*}")
    Object recognize(@RequestAttribute("identity") Sessions.Identity user,@PathVariable String doc,
            @RequestParam(defaultValue="") String provider,@RequestParam(defaultValue="false") boolean async) throws IOException {
        check("qwen".equals(provider),400,"请更新小程序后再使用云端识别。");
        if (async) return object().put("ocrTask",queue.enqueue(user.owner(),doc,false));
        return queue.synchronous(user.owner(),doc);
    }

    @GetMapping("/ocr/{doc:d[1-9][0-9]*}")
    ObjectNode status(@RequestAttribute("identity") Sessions.Identity user,@PathVariable String doc,@RequestParam String task) {
        require(task.matches("[a-f0-9]{64}"));
        return queue.status(user.owner(),doc,task);
    }

    @DeleteMapping("/ocr/{doc:d[1-9][0-9]*}")
    ObjectNode cancel(@RequestAttribute("identity") Sessions.Identity user,@PathVariable String doc,@RequestParam String task) {
        require(task.matches("[a-f0-9]{64}"));
        queue.cancel(user.owner(),doc,task);
        return object().put("ok",true);
    }

    @PostMapping("/membership/order")
    ObjectNode order(@RequestAttribute("identity") Sessions.Identity user) { return payments.create(user); }

    @GetMapping(value="/wechat/notify",produces=MediaType.TEXT_PLAIN_VALUE)
    String verify(@RequestParam Map<String,String> query) { return str(payments.read(query,null),"echostr"); }

    @PostMapping("/wechat/notify")
    ObjectNode notifyWechat(@RequestParam Map<String,String> query,HttpServletRequest request) throws IOException {
        var msg = payments.read(query,read(request,65536));
        if ("xpay_goods_deliver_notify".equals(str(msg,"Event"))) {
            try { payments.fulfill(msg); }
            catch (RuntimeException e) { return object().put("ErrCode",1).put("ErrMsg","deliver failed"); }
        }
        return object().put("ErrCode",0).put("ErrMsg","success");
    }
}

@Component
class Gate extends OncePerRequestFilter {
    private final Settings config;
    private final Sessions sessions;
    private final Semaphore uploads = new Semaphore(2);
    private final Semaphore downloads = new Semaphore(2);
    private final Semaphore logins = new Semaphore(12, true);
    private final boolean preview;

    Gate(Settings config, Sessions sessions,
            @org.springframework.beans.factory.annotation.Value("${ANWEN_PREVIEW:false}") boolean preview) {
        this.config=config;
        this.sessions=sessions;
        this.preview=preview;
        if (preview && config.jobs()) throw new IllegalArgumentException("预演环境不能启用后台任务");
    }

    @Override
    protected boolean shouldNotFilterAsyncDispatch() { return false; }

    @Override
    protected void doFilterInternal(HttpServletRequest req,HttpServletResponse res,FilterChain chain) throws IOException {
        String path = req.getRequestURI();
        boolean upload = path.equals("/v1/upload");
        boolean original = path.startsWith("/v1/original/");
        boolean login = path.equals("/v1/login");
        boolean onUploadPort = req.getLocalPort() == config.uploadPort();
        Semaphore limit = upload ? uploads : original ? downloads : login ? logins : null;
        boolean acquired = false;
        res.setHeader("Cache-Control","private, no-store");
        res.setHeader("X-Content-Type-Options","nosniff");
        try {
            boolean allowedPort = original ? req.getMethod().equals("GET")
                    : (upload ? (onUploadPort && req.getMethod().equals("POST")) : !onUploadPort);
            check(path.startsWith("/v1/") && allowedPort,404,"接口不存在。");
            if (!login && !path.equals("/v1/wechat/notify"))
                req.setAttribute("identity",sessions.authorize(req.getHeader("Authorization")));
            // An offline copy must never accept payments, edits, logins or real OCR requests.
            check(!preview,503,"预演环境不接收业务请求。");
            if (limit != null) {
                // Bound buffered transfers before parsing multipart data. Give short login
                // bursts a chance to finish without consuming more WeChat connections.
                acquired = login ? limit.tryAcquire(3, java.util.concurrent.TimeUnit.SECONDS) : limit.tryAcquire();
                check(acquired,429,"服务繁忙，请稍后重试。");
            }
            chain.doFilter(req,res);
        } catch (Exception error) {
            if (error instanceof InterruptedException) Thread.currentThread().interrupt();
            if (res.isCommitted()) return;
            Throwable cause = error instanceof ServletException && error.getCause()!=null ? error.getCause() : error;
            Failure failure;
            if (cause instanceof Failure known) failure=known;
            else if (cause instanceof MaxUploadSizeExceededException) failure=new Failure(413,Originals.TOO_LARGE);
            else if (cause instanceof MultipartException) failure=new Failure(400,"无法读取上传文件。");
            else {
                logger.warn("接口处理失败 " + cause.getClass().getSimpleName());
                failure=new Failure(503,"服务暂时不可用，请保留原件后重试。");
            }
            res.resetBuffer();
            res.setStatus(failure.status);
            if (failure.status==429) res.setHeader("Retry-After","2");
            res.setContentType("application/json; charset=utf-8");
            res.getOutputStream().write(object().put("error",failure.getMessage()).toString()
                    .getBytes(java.nio.charset.StandardCharsets.UTF_8));
        } finally { if (acquired) limit.release(); }
    }
}
