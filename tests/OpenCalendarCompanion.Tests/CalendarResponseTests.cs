using System.Net;
using System.Text.Json;
using Companion;
using Xunit;

namespace OpenCalendarCompanion.Tests;

public class CalendarResponseTests
{
    [Theory]
    [InlineData("accept", "accept")]
    [InlineData("decline", "decline")]
    [InlineData("tentativelyAccept", "tentativelyaccept")]
    public async Task SendsResponseForEncodedEventId(string response, string action)
    {
        var tokens = new FakeTokens();
        using var handler = new ResponseHandler();
        using var client = new HttpClient(handler);

        await new OutlookRestSource(tokens, client).RespondAsync("invite/+?=#", response);

        var request = Assert.Single(handler.Requests);
        Assert.Equal(HttpMethod.Post, request.Method);
        Assert.Equal($"https://outlook.example/api/v2.0/me/events/invite%2F%2B%3F%3D%23/{action}", request.Url);
        Assert.Equal("Bearer first", request.Authorization);
        using var body = JsonDocument.Parse(request.Body);
        Assert.True(body.RootElement.GetProperty("SendResponse").GetBoolean());
    }

    [Fact]
    public async Task RefreshesUnauthorizedTokenAndRetriesResponseOnce()
    {
        var tokens = new FakeTokens();
        using var handler = new ResponseHandler(HttpStatusCode.Unauthorized, HttpStatusCode.Accepted);
        using var client = new HttpClient(handler);

        await new OutlookRestSource(tokens, client).RespondAsync("invite", "accept");

        Assert.Equal(1, tokens.Invalidations);
        Assert.Equal(2, handler.Requests.Count);
        Assert.Equal("Bearer refreshed", handler.Requests[1].Authorization);
        Assert.Equal(handler.Requests[0].Body, handler.Requests[1].Body);
    }

    [Theory]
    [InlineData(HttpStatusCode.Forbidden, 1)]
    [InlineData(HttpStatusCode.InternalServerError, 1)]
    [InlineData(HttpStatusCode.Unauthorized, 2)]
    public async Task SurfacesFailureWithoutRepeatedWrites(HttpStatusCode status, int attempts)
    {
        using var handler = new ResponseHandler(status, status);
        using var client = new HttpClient(handler);

        var error = await Assert.ThrowsAsync<HttpRequestException>(() =>
            new OutlookRestSource(new FakeTokens(), client).RespondAsync("invite", "decline"));

        Assert.Equal(status, error.StatusCode);
        Assert.Equal(attempts, handler.Requests.Count);
    }

    [Theory]
    [InlineData("", "accept")]
    [InlineData(" ", "accept")]
    [InlineData("invite", "follow")]
    [InlineData("invite", "../delete")]
    public async Task RejectsInvalidInputBeforeSending(string id, string response)
    {
        using var handler = new ResponseHandler();
        using var client = new HttpClient(handler);

        await Assert.ThrowsAnyAsync<ArgumentException>(() =>
            new OutlookRestSource(new FakeTokens(), client).RespondAsync(id, response));

        Assert.Empty(handler.Requests);
    }

    sealed class FakeTokens : ITokenProvider
    {
        public string Host => "https://outlook.example";
        public int Invalidations { get; private set; }
        public Task<string> GetTokenAsync(string resource = TokenResource.Outlook) =>
            Task.FromResult(Invalidations == 0 ? "Bearer first" : "Bearer refreshed");
        public void Invalidate(string resource = TokenResource.Outlook) => Invalidations++;
    }

    sealed class ResponseHandler(params HttpStatusCode[] statuses) : HttpMessageHandler
    {
        public List<(HttpMethod Method, string Url, string? Authorization, string Body)> Requests { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Requests.Add((request.Method, request.RequestUri!.AbsoluteUri,
                request.Headers.Authorization?.ToString(), await request.Content!.ReadAsStringAsync(ct)));
            return new HttpResponseMessage(statuses.Length == 0 ? HttpStatusCode.Accepted
                : statuses[Math.Min(Requests.Count - 1, statuses.Length - 1)]);
        }
    }
}
