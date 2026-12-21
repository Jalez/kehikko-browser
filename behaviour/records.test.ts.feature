Feature: Browser records

  @UC-BROWSER-15
  Scenario: I record a walkthrough
    When I record a walkthrough
    Then steps and screenshots remain available

  @UC-BROWSER-16
  Scenario: I record a reproduction
    When I record a reproduction
    Then the step includes its action and result

  @UC-BROWSER-17
  Scenario: an agent tries to post comparison pictures without approval
    When an agent tries to post comparison pictures without approval
    Then the tracker receives nothing

  @UC-BROWSER-18
  Scenario: I approve comparison pictures in the page
    When I approve comparison pictures in the page
    Then the ticketed action authorizes posting

  @UC-BROWSER-19
  Scenario: an agent opens a reference
    When an agent opens a reference
    Then Browser requests the corresponding view or page

  @UC-BROWSER-20
  Scenario: an agent inspects errors
    When an agent inspects errors
    Then console and network failures come from the same record
