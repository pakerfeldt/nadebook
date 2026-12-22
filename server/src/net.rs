//! A connection that is dropped when the other end stops taking what we send. (hyper has a time limit for
//! reading a request, not for sending the answer.)
use std::{future::Future, io, pin::Pin, task::{Context, Poll}, time::Duration};
use tokio::{io::{AsyncRead, AsyncWrite, ReadBuf}, net::TcpStream, time::{Instant, Sleep, sleep}};

const STUCK: Duration = Duration::from_secs(30);

pub struct Impatient {
    stream: TcpStream,
    limit: Pin<Box<Sleep>>,
    waiting: bool,
}
impl Impatient {
    pub fn new(stream: TcpStream) -> Self {
        Impatient { stream, limit: Box::pin(sleep(STUCK)), waiting: false }
    }
    /// Any progress starts the time again.
    fn watch<T>(&mut self, cx: &mut Context<'_>, got: Poll<io::Result<T>>) -> Poll<io::Result<T>> {
        if got.is_ready() {
            self.waiting = false;
            return got;
        }
        if !self.waiting {
            self.waiting = true;
            self.limit.as_mut().reset(Instant::now() + STUCK);
        }
        self.limit.as_mut().poll(cx).map(|_| Err(io::ErrorKind::TimedOut.into()))
    }
}
impl AsyncRead for Impatient {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_read(cx, buf)
    }
}
impl AsyncWrite for Impatient {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        let got = Pin::new(&mut self.stream).poll_write(cx, buf);
        self.watch(cx, got)
    }
    fn poll_write_vectored(mut self: Pin<&mut Self>, cx: &mut Context<'_>, bufs: &[io::IoSlice<'_>]) -> Poll<io::Result<usize>> {
        let got = Pin::new(&mut self.stream).poll_write_vectored(cx, bufs);
        self.watch(cx, got)
    }
    fn is_write_vectored(&self) -> bool {
        self.stream.is_write_vectored()
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}
