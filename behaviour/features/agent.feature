Feature: An agent works on the page I see
  @UC-BROWSER-24
  Scenario: Submit the message form through the Browser tools
    Given the agent opens the message form
    When the agent finds and fills the message field and presses Enter
    Then the site receives the message and the agent can capture the result
